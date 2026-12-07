(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function mulberry32(seed) {
    return function random() {
      let value = (seed += 0x6d2b79f5);
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function setRangeProgress(input) {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const value = Number(input.value);
    const progress = max === min ? 0 : ((value - min) / (max - min)) * 100;
    input.style.setProperty("--range-progress", `${progress}%`);
  }

  $$('input[type="range"]').forEach((input) => {
    setRangeProgress(input);
    input.addEventListener("input", () => setRangeProgress(input));
  });

  // Scroll reveal with a static, fully readable fallback.
  const revealItems = $$(".reveal");
  if ("IntersectionObserver" in window && !prefersReducedMotion) {
    const revealObserver = new IntersectionObserver(
      (entries, observer) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -5% 0px" }
    );
    revealItems.forEach((item) => revealObserver.observe(item));
  } else {
    revealItems.forEach((item) => item.classList.add("is-visible"));
  }

  const Simulation = (() => {
    const AGENT_COUNT = 160;
    const TOTAL_ROUNDS = 10;
    const canvas = $("#opinionCanvas");
    const field = $("#opinionField");
    const trendCanvas = $("#trendCanvas");
    const tooltip = $("#agentTooltip");
    const toggleButton = $("#simToggle");
    const stepButton = $("#simStep");
    const resetButton = $("#simReset");
    const status = $("#simStatus");
    const context = canvas?.getContext("2d");
    const trendContext = trendCanvas?.getContext("2d");

    if (!canvas || !field || !context) return null;

    const controls = {
      actual: $("#actualSupport"),
      controversy: $("#controversy"),
      fear: $("#isolationFear"),
      safety: $("#safety"),
    };
    const outputs = {
      actual: $("#actualSupportValue"),
      controversy: $("#controversyValue"),
      fear: $("#isolationFearValue"),
      safety: $("#safetyValue"),
    };
    const display = {
      round: $("#roundValue"),
      privateA: $("#privateA"),
      privateB: $("#privateB"),
      publicA: $("#publicA"),
      publicB: $("#publicB"),
      privateBarA: $("#privateBarA"),
      privateBarB: $("#privateBarB"),
      publicBarA: $("#publicBarA"),
      publicBarB: $("#publicBarB"),
      gap: $("#visibilityGap"),
      silent: $("#silentCount"),
      silenceBar: $("#silenceBar"),
      silenceChange: $("#silenceChange"),
      center: $("#centerVisible"),
      narrative: $("#labNarrative"),
    };

    let mediaBias = 1;
    let agents = [];
    let round = 0;
    let history = [];
    let running = false;
    let timer = null;
    let animationFrame = null;
    let hoveredAgent = null;
    let resizeObserver = null;
    let visible = true;

    function settings() {
      return {
        actualA: Number(controls.actual?.value || 52),
        controversy: Number(controls.controversy?.value || 74),
        fear: Number(controls.fear?.value || 68),
        safety: Number(controls.safety?.value || 20),
        mediaBias,
      };
    }

    function assignAgents() {
      const config = settings();
      const random = mulberry32(17041974);
      const aCount = Math.round((config.actualA / 100) * AGENT_COUNT);
      const opinions = Array.from({ length: AGENT_COUNT }, (_, index) => index < aCount);

      // Deterministic shuffle keeps the visual composition stable while the opinion count changes.
      for (let index = opinions.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(random() * (index + 1));
        [opinions[index], opinions[swap]] = [opinions[swap], opinions[index]];
      }

      agents = opinions.map((isA, index) => {
        const angle = index * 0.42 + (isA ? 0 : Math.PI * 0.24);
        const radiusBase = 0.31 + Math.pow(index / AGENT_COUNT, 0.92) * 0.69;
        return {
          index,
          isA,
          angle,
          radiusBase,
          susceptibility: 0.66 + random() * 0.7,
          confidence: random(),
          roll: random(),
          jitter: random() * Math.PI * 2,
          hardcore: random() < 0.11,
          speaking: false,
          x: 0,
          y: 0,
          radius: 3,
        };
      });
    }

    function perceivedClimate() {
      const config = settings();
      const latest = history[history.length - 1];
      const observedA = latest ? latest.publicA / 100 : config.actualA / 100;
      const mediaStrength = 0.1 + (config.controversy / 100) * 0.11;
      const mediaTarget =
        config.mediaBias === 0 ? 0.5 : 0.5 + config.mediaBias * mediaStrength;
      const observationWeight = 0.66 - (config.safety / 100) * 0.1;
      return clamp(observedA * observationWeight + mediaTarget * (1 - observationWeight), 0.03, 0.97);
    }

    function getSpeakingProbability(agent, perceivedA, baseline = false) {
      const config = settings();
      const fit = agent.isA ? perceivedA - 0.5 : 0.5 - perceivedA;
      const fear = config.fear / 100;
      const controversy = config.controversy / 100;
      const safety = config.safety / 100;
      const pressure = fear * (0.45 + controversy * 0.9) * (1 - safety * 0.68);
      const climateSensitivity = (1 - safety * 0.75) * (0.7 + pressure * 4.2);
      let probability = 0.69 + safety * 0.16 - fear * 0.08;

      if (baseline) {
        probability += agent.confidence * 0.08;
        probability += fit * 0.18;
      } else if (agent.hardcore) {
        probability += 0.16 + agent.confidence * 0.07 + Math.max(0, fit) * 0.08;
      } else {
        probability += fit * climateSensitivity * agent.susceptibility;
        probability += agent.confidence * 0.1;
      }

      return clamp(probability, 0.035, 0.965);
    }

    function runBaseline() {
      const config = settings();
      const perceived = config.actualA / 100;
      agents.forEach((agent) => {
        agent.speaking = agent.roll < getSpeakingProbability(agent, perceived, true);
      });
      const counts = countCurrent();
      const publicA = counts.spoken === 0 ? config.actualA : (counts.aSpoken / counts.spoken) * 100;
      history = [
        {
          round: 0,
          trueA: config.actualA,
          publicA,
          silent: AGENT_COUNT - counts.spoken,
          perceivedA: perceived * 100,
        },
      ];
    }

    function countCurrent() {
      return agents.reduce(
        (counts, agent) => {
          if (agent.speaking) {
            counts.spoken += 1;
            if (agent.isA) counts.aSpoken += 1;
            else counts.bSpoken += 1;
          }
          return counts;
        },
        { spoken: 0, aSpoken: 0, bSpoken: 0 }
      );
    }

    function advanceRound() {
      if (round >= TOTAL_ROUNDS) {
        stop();
        announce("模拟已完成十轮。可以改变参数，观察另一次结果。");
        return;
      }

      const perceivedA = perceivedClimate();
      round += 1;

      agents.forEach((agent) => {
        const probability = getSpeakingProbability(agent, perceivedA);
        // A small evolving phase offset prevents all rounds from looking mechanically identical.
        const roundNoise = ((agent.roll * 17 + round * 0.23) % 1) * 0.11 - 0.055;
        agent.speaking = probability + roundNoise > agent.roll;
      });

      const counts = countCurrent();
      const config = settings();
      const publicA = counts.spoken === 0 ? 0 : (counts.aSpoken / counts.spoken) * 100;
      history.push({
        round,
        trueA: config.actualA,
        publicA,
        silent: AGENT_COUNT - counts.spoken,
        perceivedA: perceivedA * 100,
      });

      render();
      updateNarrative();
      announce(
        `第 ${round} 轮：私下的 A 方支持率为 ${config.actualA}%，公开可见的 A 方比例为 ${Math.round(publicA)}%，${AGENT_COUNT - counts.spoken} 人本轮没有发声。`
      );

      if (round >= TOTAL_ROUNDS) stop();
    }

    function updateNarrative() {
      const config = settings();
      const latest = history[history.length - 1];
      if (!latest || !display.narrative) return;
      const gap = latest.publicA - latest.trueA;
      const silence = latest.silent;
      let text = "";

      if (round === 0) {
        text = "这是初始公开画面。颜色比例仍未偏离私下立场太多；接下来，感知与表达开始互相影响。";
      } else if (silence >= 112) {
        text = `已有 ${silence} 人在本轮保持沉默。可见样本越少，公众越容易把“谁在说”误当成“多数人怎么想”。`;
      } else if (config.safety >= 72 && Math.abs(gap) < 9) {
        text = "安全空间提高了两种意见的表达率，公开画面重新接近真实分布。降低代价，往往比要求个人“更勇敢”更有效。";
      } else if (gap >= 15) {
        text = `A 方私下支持率是 ${Math.round(latest.trueA)}%，但公开画面里达到 ${Math.round(latest.publicA)}%。差异来自表达，而非所有人改变了立场。`;
      } else if (gap <= -15) {
        text = `私下较弱的 B 方反而在公开画面中占优。可见性被媒体倾向与表达意愿共同改写，不能把热度直接当作人数。`;
      } else if (config.mediaBias === 0 && round >= 4) {
        text = "媒体倾向设为均衡后，螺旋仍可能缓慢发生，但偏离明显减弱。感知气候不只由媒体决定。";
      } else {
        text = `公开 A 方比私下支持率相差 ${Math.abs(Math.round(gap))} 个百分点。继续推进，观察沉默是否被下一轮误读成多数。`;
      }
      display.narrative.textContent = text;
    }

    function render() {
      const config = settings();
      const latest = history[history.length - 1] || {
        trueA: config.actualA,
        publicA: config.actualA,
        silent: 0,
      };
      const privateA = config.actualA;
      const privateB = 100 - privateA;
      const publicA = latest.publicA;
      const publicB = 100 - publicA;
      const gap = publicA - privateA;

      if (display.round) display.round.textContent = String(round).padStart(2, "0");
      if (display.privateA) display.privateA.textContent = `${Math.round(privateA)}%`;
      if (display.privateB) display.privateB.textContent = `${Math.round(privateB)}%`;
      if (display.publicA) display.publicA.textContent = `${Math.round(publicA)}%`;
      if (display.publicB) display.publicB.textContent = `${Math.round(publicB)}%`;
      if (display.privateBarA) display.privateBarA.style.width = `${privateA}%`;
      if (display.privateBarB) display.privateBarB.style.width = `${privateB}%`;
      if (display.publicBarA) display.publicBarA.style.width = `${publicA}%`;
      if (display.publicBarB) display.publicBarB.style.width = `${publicB}%`;
      if (display.center) {
        display.center.textContent =
          latest.silent === AGENT_COUNT ? "等待发声" : `A · ${Math.round(publicA)}%`;
      }
      if (display.gap) {
        const sign = gap >= 0 ? "+" : "";
        display.gap.textContent = `A 被看见的程度 ${sign}${Math.round(gap)} 个百分点`;
      }
      if (display.silent) display.silent.textContent = String(latest.silent);
      if (display.silenceBar) {
        display.silenceBar.style.width = `${(latest.silent / AGENT_COUNT) * 100}%`;
      }
      if (display.silenceChange) {
        display.silenceChange.textContent =
          round === 0 ? "初始表达的沉默比例" : `本轮 ${latest.silent} 人没有进入视野`;
      }

      updateNarrative();
      drawTrend();
    }

    function resizeCanvas(target, ctx) {
      const rect = target.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      target.width = Math.max(1, Math.round(rect.width * dpr));
      target.height = Math.max(1, Math.round(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { width: rect.width, height: rect.height, dpr };
    }

    function drawSimulation(time = performance.now()) {
      if (!visible) {
        animationFrame = requestAnimationFrame(drawSimulation);
        return;
      }

      const rect = canvas.getBoundingClientRect();
      const width = rect.width;
      const height = rect.height;
      if (!width || !height) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (
        canvas.width !== Math.round(width * dpr) ||
        canvas.height !== Math.round(height * dpr)
      ) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);

      const cx = width / 2;
      const cy = height / 2;
      const maxRadius = Math.min(width, height) * 0.45;
      const minRadius = Math.max(55, Math.min(width, height) * 0.17);
      const seconds = time / 1000;

      // Faint orbit marks orient the eye without implying a precise statistical chart.
      context.save();
      context.translate(cx, cy);
      [0.35, 0.58, 0.82, 1].forEach((step, ringIndex) => {
        context.beginPath();
        context.strokeStyle = `rgba(243, 240, 232, ${0.035 + ringIndex * 0.012})`;
        context.lineWidth = 1;
        context.setLineDash(ringIndex === 3 ? [3, 8] : [1, 10]);
        context.beginPath();
        context.arc(0, 0, maxRadius * step, 0, Math.PI * 2);
        context.stroke();
      });
      context.restore();

      agents.forEach((agent) => {
        const radius = minRadius + agent.radiusBase * (maxRadius - minRadius);
        const angle = agent.angle + (prefersReducedMotion ? 0 : Math.sin(seconds * 0.16 + agent.jitter) * 0.007);
        const x = cx + Math.cos(angle) * radius;
        const y = cy + Math.sin(angle) * radius;
        agent.x = x;
        agent.y = y;
        const color = agent.isA ? "#e85f37" : "#62b8ab";

        if (agent.speaking) {
          const glow = 0.32 + Math.sin(seconds * 1.6 + agent.jitter) * 0.12;
          if (!prefersReducedMotion || agent === hoveredAgent) {
            context.beginPath();
            context.strokeStyle = agent.isA
              ? `rgba(232, 95, 55, ${glow * 0.17})`
              : `rgba(98, 184, 171, ${glow * 0.14})`;
            context.lineWidth = 1;
            context.moveTo(cx, cy);
            context.lineTo(x, y);
            context.stroke();
          }
          agent.radius = 2.9 + Math.sin(seconds * 1.4 + agent.jitter) * 0.35;
          context.globalAlpha = 0.96;
        } else {
          agent.radius = 1.2 + (agent.isA ? 0.25 : 0);
          context.globalAlpha = agent.hardcore ? 0.36 : 0.16;
        }

        if (agent === hoveredAgent) {
          context.globalAlpha = 1;
          context.beginPath();
          context.arc(x, y, 10, 0, Math.PI * 2);
          context.strokeStyle = "rgba(243, 240, 232, 0.8)";
          context.lineWidth = 1;
          context.stroke();
        }

        context.beginPath();
        context.arc(x, y, agent.radius, 0, Math.PI * 2);
        context.fillStyle = agent.speaking ? color : agent.isA ? "#8c5d4e" : "#4e7770";
        context.fill();

        if (agent.speaking) {
          context.beginPath();
          context.arc(x, y, agent.radius + 2.4, 0, Math.PI * 2);
          context.strokeStyle = agent.isA ? "rgba(232, 95, 55, .32)" : "rgba(98, 184, 171, .28)";
          context.lineWidth = 0.7;
          context.stroke();
        }
        context.globalAlpha = 1;
      });

      if (!prefersReducedMotion) animationFrame = requestAnimationFrame(drawSimulation);
    }

    function drawTrend() {
      if (!trendCanvas || !trendContext) return;
      const rect = trendCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (
        trendCanvas.width !== Math.round(rect.width * dpr) ||
        trendCanvas.height !== Math.round(rect.height * dpr)
      ) {
        trendCanvas.width = Math.round(rect.width * dpr);
        trendCanvas.height = Math.round(rect.height * dpr);
      }
      trendContext.setTransform(dpr, 0, 0, dpr, 0, 0);
      trendContext.clearRect(0, 0, rect.width, rect.height);

      const left = 20;
      const right = rect.width - 5;
      const top = 8;
      const bottom = rect.height - 15;
      const plotWidth = right - left;
      const plotHeight = bottom - top;
      const xAt = (index) => left + (index / TOTAL_ROUNDS) * plotWidth;
      const yAt = (value) => top + (1 - clamp(value, 0, 100) / 100) * plotHeight;

      trendContext.strokeStyle = "rgba(243, 240, 232, .09)";
      trendContext.lineWidth = 1;
      [0, 50, 100].forEach((value) => {
        trendContext.beginPath();
        trendContext.moveTo(left, yAt(value));
        trendContext.lineTo(right, yAt(value));
        trendContext.stroke();
        trendContext.fillStyle = "rgba(243, 240, 232, .28)";
        trendContext.font = '7px "Cascadia Mono", Consolas, monospace';
        trendContext.fillText(String(value), 0, yAt(value) + 2.5);
      });

      if (history.length === 0) return;

      trendContext.beginPath();
      history.forEach((point, index) => {
        if (index === 0) trendContext.moveTo(xAt(index), yAt(point.trueA));
        else trendContext.lineTo(xAt(index), yAt(point.trueA));
      });
      trendContext.strokeStyle = "#62b8ab";
      trendContext.lineWidth = 1.5;
      trendContext.stroke();

      if (history.length > 1) {
        trendContext.save();
        trendContext.setLineDash([5, 4]);
        trendContext.beginPath();
        history.forEach((point, index) => {
          if (index === 0) trendContext.moveTo(xAt(index), yAt(point.publicA));
          else trendContext.lineTo(xAt(index), yAt(point.publicA));
        });
        trendContext.strokeStyle = "#e85f37";
        trendContext.lineWidth = 2;
        trendContext.stroke();
        trendContext.restore();
      }

      const last = history[history.length - 1];
      trendContext.beginPath();
      trendContext.arc(xAt(history.length - 1), yAt(last.trueA), 2.4, 0, Math.PI * 2);
      trendContext.fillStyle = "#62b8ab";
      trendContext.fill();

      trendContext.beginPath();
      trendContext.arc(xAt(history.length - 1), yAt(last.publicA), 2.8, 0, Math.PI * 2);
      trendContext.fillStyle = "#e85f37";
      trendContext.fill();
    }

    function setPlayingState(isRunning) {
      running = isRunning;
      if (!toggleButton) return;
      toggleButton.classList.toggle("is-playing", running);
      toggleButton.setAttribute("aria-label", running ? "暂停模拟" : "开始模拟");
      const label = $("span", toggleButton);
      if (label) label.textContent = running ? "暂停" : round >= TOTAL_ROUNDS ? "再来" : "开始";
    }

    function start() {
      if (round >= TOTAL_ROUNDS) reset();
      if (running) return;
      setPlayingState(true);
      timer = window.setInterval(advanceRound, 880);
    }

    function stop() {
      if (timer) window.clearInterval(timer);
      timer = null;
      setPlayingState(false);
    }

    function toggle() {
      if (running) stop();
      else start();
    }

    function reset() {
      stop();
      round = 0;
      hoveredAgent = null;
      if (tooltip) tooltip.hidden = true;
      assignAgents();
      runBaseline();
      render();
      drawTrend();
      announce("模拟已重置。当前为初始公开画面。");
    }

    function updateControlLabels() {
      const config = settings();
      if (outputs.actual) outputs.actual.textContent = `${config.actualA}%`;
      if (outputs.controversy) outputs.controversy.textContent = String(config.controversy);
      if (outputs.fear) outputs.fear.textContent = String(config.fear);
      if (outputs.safety) outputs.safety.textContent = String(config.safety);
      Object.values(controls).forEach((input) => input && setRangeProgress(input));
    }

    function onControlChange() {
      stop();
      updateControlLabels();
      reset();
    }

    function applyPreset(name) {
      const presets = {
        classic: { actual: 52, controversy: 74, fear: 68, safety: 20, bias: 1 },
        safety: { actual: 52, controversy: 70, fear: 62, safety: 86, bias: 1 },
        reverse: { actual: 56, controversy: 76, fear: 64, safety: 20, bias: -1 },
      };
      const preset = presets[name];
      if (!preset) return;
      controls.actual.value = preset.actual;
      controls.controversy.value = preset.controversy;
      controls.fear.value = preset.fear;
      controls.safety.value = preset.safety;
      setMediaBias(preset.bias);
      updateControlLabels();
      reset();
    }

    function setMediaBias(value) {
      mediaBias = value;
      $$("[data-media-bias]").forEach((button) => {
        const active = Number(button.dataset.mediaBias) === value;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      });
    }

    function announce(message) {
      if (!status) return;
      status.textContent = "";
      window.setTimeout(() => {
        status.textContent = message;
      }, 30);
    }

    function nearestAgent(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      let closest = null;
      let distance = 13;
      agents.forEach((agent) => {
        const current = Math.hypot(agent.x - x, agent.y - y);
        if (current < distance) {
          closest = agent;
          distance = current;
        }
      });
      return closest;
    }

    function showTooltip(agent, event) {
      if (!tooltip) return;
      const rect = field.getBoundingClientRect();
      const localX = event.clientX - rect.left;
      const localY = event.clientY - rect.top;
      tooltip.innerHTML = `<strong>个体 ${String(agent.index + 1).padStart(3, "0")}</strong>私下立场：${agent.isA ? "A" : "B"}<br>本轮表达：${agent.speaking ? "已进入公共视野" : "选择沉默"}<br>${agent.hardcore ? "类型：较不受气候影响的硬核成员" : "类型：会估计表达风险的一般成员"}`;
      tooltip.style.left = `${Math.min(localX, rect.width - 185)}px`;
      tooltip.style.top = `${clamp(localY, 45, rect.height - 45)}px`;
      tooltip.hidden = false;
    }

    function bindEvents() {
      Object.values(controls).forEach((input) => {
        input?.addEventListener("input", onControlChange);
      });
      $$("[data-media-bias]").forEach((button) => {
        button.addEventListener("click", () => {
          setMediaBias(Number(button.dataset.mediaBias));
          reset();
        });
      });
      $$("[data-preset]").forEach((button) => {
        button.addEventListener("click", () => applyPreset(button.dataset.preset));
      });
      toggleButton?.addEventListener("click", toggle);
      stepButton?.addEventListener("click", () => {
        stop();
        advanceRound();
      });
      resetButton?.addEventListener("click", reset);

      canvas.addEventListener("pointermove", (event) => {
        hoveredAgent = nearestAgent(event.clientX, event.clientY);
        canvas.style.cursor = hoveredAgent ? "crosshair" : "default";
        if (hoveredAgent) showTooltip(hoveredAgent, event);
        else if (tooltip) tooltip.hidden = true;
      });
      canvas.addEventListener("pointerleave", () => {
        hoveredAgent = null;
        if (tooltip) tooltip.hidden = true;
      });
      canvas.addEventListener("click", (event) => {
        const agent = nearestAgent(event.clientX, event.clientY);
        if (agent) showTooltip(agent, event);
      });

      if ("ResizeObserver" in window) {
        resizeObserver = new ResizeObserver(() => {
          drawTrend();
          if (prefersReducedMotion) drawSimulation();
        });
        resizeObserver.observe(canvas);
        resizeObserver.observe(trendCanvas);
      }

      if ("IntersectionObserver" in window) {
        const fieldObserver = new IntersectionObserver(
          ([entry]) => {
            visible = entry.isIntersecting;
          },
          { threshold: 0.02 }
        );
        fieldObserver.observe(field);
      }
    }

    function init() {
      updateControlLabels();
      bindEvents();
      reset();
      if (!prefersReducedMotion) animationFrame = requestAnimationFrame(drawSimulation);
      else drawSimulation(performance.now());
    }

    return { init };
  })();

  const Explainer = (() => {
    const player = $("#explainerPlayer");
    if (!player) return null;

    const toggle = $("#filmToggle");
    const reset = $("#filmReset");
    const scrub = $("#filmScrub");
    const elapsedLabel = $("#filmElapsed");
    const timecode = $("#filmTimecode");
    const dotsRoot = $("#filmDots");
    const climateValue = $("#filmClimateValue");
    const climateLabel = $("#filmClimateLabel");
    const sceneNo = $("#filmSceneNo");
    const kicker = $("#filmKicker");
    const title = $("#filmTitle");
    const body = $("#filmBody");
    const stamp = $("#filmStamp");
    const sceneButtons = $$("[data-scene-jump]", player);

    const scenes = [
      {
        start: 0,
        duration: 9,
        kicker: "私下立场",
        title: "一开始，两种声音都在场。",
        body: "A 方私下支持率为 52%，B 方为 48%。如果每个人都能立刻公开表达，画面本应接近这个比例。",
        climate: "52%",
        climateLabel: "两种意见规模接近",
        stamp: ["观察", "不是表态"],
      },
      {
        start: 9,
        duration: 9,
        kicker: "感知意见气候",
        title: "人们先看“风往哪边吹”。",
        body: "媒体呈现、点赞、评论、熟人态度和未来趋势共同组成意见气候。诺依曼把这种对分布的日常估计称为“准统计感官”。",
        climate: "71%",
        climateLabel: "A 看起来正在扩大",
        stamp: ["感知", "不等于事实"],
      },
      {
        start: 18,
        duration: 9,
        kicker: "估算孤立风险",
        title: "少数不是先改主意，而是先算代价。",
        body: "当 B 方预计公开表达会招来反驳、嘲讽或关系损失，最省力的选择可能是少说、不说，或只在安全的小圈子里说。",
        climate: "71%",
        climateLabel: "B 方压低公开表达",
        stamp: ["沉默", "不是同意"],
      },
      {
        start: 27,
        duration: 9,
        kicker: "可见性重新分配",
        title: "说得更多的一方，看起来更像多数。",
        body: "A 方私下并未增加到 81%，只是更愿意发声；B 方的沉默却被误读为反对者不多，或被误读为已经默认。",
        climate: "81%",
        climateLabel: "公开画面明显偏斜",
        stamp: ["公开", "不是全部"],
      },
      {
        start: 36,
        duration: 10,
        kicker: "反馈回路完成",
        title: "沉默，反过来成为“多数”的证据。",
        body: "下一轮的人看到更单一的公开画面，表达意愿继续分化。螺旋可以自我强化，但不是必然：硬核少数、支持网络、安全表达与真实数据都能将它打断。",
        climate: "88%",
        climateLabel: "可见性完成放大",
        stamp: ["反馈", "可以被打破"],
      },
    ];

    const totalDuration = scenes.reduce((sum, scene) => sum + scene.duration, 0);
    let elapsed = 0;
    let playing = false;
    let animationId = null;
    let lastTimestamp = 0;
    let currentScene = -1;

    function makeFilmDots() {
      if (!dotsRoot) return;
      dotsRoot.innerHTML = "";
      const random = mulberry32(19651980);
      const count = 42;
      for (let index = 0; index < count; index += 1) {
        const dot = document.createElement("i");
        dot.className = `film-dot ${index < 22 ? "a" : "b"}`;
        const angle = index * 2.39996 + random() * 0.35;
        const radius = 26 + Math.sqrt(random()) * 23;
        const x = 50 + Math.cos(angle) * radius;
        const y = 50 + Math.sin(angle) * radius * 0.8;
        dot.style.setProperty("--x", `${clamp(x, 4, 96)}%`);
        dot.style.setProperty("--y", `${clamp(y, 8, 92)}%`);
        dot.style.setProperty("--size", `${5 + random() * 7}px`);
        dot.style.setProperty("--delay", `${-random() * 5}s`);
        dot.style.setProperty("--dot-opacity", `${0.62 + random() * 0.34}`);
        dotsRoot.appendChild(dot);
      }
    }

    function formatTime(value) {
      const seconds = Math.max(0, Math.floor(value));
      return `0:${String(seconds).padStart(2, "0")}`;
    }

    function sceneForTime(value) {
      let index = 0;
      scenes.forEach((scene, sceneIndex) => {
        if (value >= scene.start) index = sceneIndex;
      });
      return index;
    }

    function renderScene(force = false) {
      const sceneIndex = sceneForTime(elapsed);
      const scene = scenes[sceneIndex];
      player.dataset.scene = String(sceneIndex);
      player.classList.toggle("is-pressured", sceneIndex >= 2);
      player.classList.toggle("is-spiraled", sceneIndex === 4);

      if (force || currentScene !== sceneIndex) {
        if (sceneNo) sceneNo.textContent = `${String(sceneIndex + 1).padStart(2, "0")} / 05`;
        if (kicker) kicker.textContent = scene.kicker;
        if (title) title.textContent = scene.title;
        if (body) body.textContent = scene.body;
        if (climateValue) climateValue.textContent = scene.climate;
        if (climateLabel) climateLabel.textContent = scene.climateLabel;
        if (stamp) {
          stamp.innerHTML = `<span>${scene.stamp[0]}</span><strong>${scene.stamp[1]}</strong>`;
        }
        sceneButtons.forEach((button, index) => {
          button.classList.toggle("active", index === sceneIndex);
          button.setAttribute("aria-current", index === sceneIndex ? "step" : "false");
        });
        currentScene = sceneIndex;
      }

      const rounded = Math.min(totalDuration, Math.round(elapsed * 10) / 10);
      if (scrub) scrub.value = String(rounded);
      if (scrub) scrub.style.setProperty("--film-progress", `${(rounded / totalDuration) * 100}%`);
      if (elapsedLabel) elapsedLabel.textContent = formatTime(elapsed);
      if (timecode) timecode.textContent = formatTime(elapsed);
    }

    function setPlaying(value) {
      playing = value;
      player.classList.toggle("is-playing", playing);
      if (toggle) {
        toggle.classList.toggle("is-playing", playing);
        toggle.setAttribute("aria-label", playing ? "暂停动态讲解" : "播放动态讲解");
      }
      if (playing) {
        lastTimestamp = 0;
        if (!animationId) animationId = requestAnimationFrame(tick);
      } else if (animationId) {
        cancelAnimationFrame(animationId);
        animationId = null;
      }
    }

    function tick(timestamp) {
      animationId = null;
      if (!playing) return;
      if (!lastTimestamp) lastTimestamp = timestamp;
      const delta = Math.min(0.2, (timestamp - lastTimestamp) / 1000);
      lastTimestamp = timestamp;
      elapsed = Math.min(totalDuration, elapsed + delta);
      renderScene();

      if (elapsed >= totalDuration) {
        setPlaying(false);
        return;
      }
      animationId = requestAnimationFrame(tick);
    }

    function togglePlayback() {
      if (elapsed >= totalDuration) {
        elapsed = 0;
        currentScene = -1;
        renderScene(true);
      }
      setPlaying(!playing);
    }

    function resetPlayback() {
      setPlaying(false);
      elapsed = 0;
      currentScene = -1;
      renderScene(true);
    }

    function jumpToScene(index) {
      if (!scenes[index]) return;
      setPlaying(false);
      elapsed = scenes[index].start + 0.01;
      currentScene = -1;
      renderScene(true);
    }

    function bindEvents() {
      toggle?.addEventListener("click", togglePlayback);
      reset?.addEventListener("click", resetPlayback);
      scrub?.addEventListener("input", () => {
        setPlaying(false);
        elapsed = Number(scrub.value);
        renderScene();
      });
      sceneButtons.forEach((button, index) => {
        button.addEventListener("click", () => jumpToScene(index));
      });
      player.addEventListener("keydown", (event) => {
        if (event.code === "Space" && event.target === player) {
          event.preventDefault();
          togglePlayback();
        }
      });
    }

    function init() {
      makeFilmDots();
      if (scrub) {
        scrub.max = String(totalDuration);
        setRangeProgress(scrub);
      }
      bindEvents();
      renderScene(true);
    }

    return { init };
  })();

  Simulation?.init();
  Explainer?.init();
})();
