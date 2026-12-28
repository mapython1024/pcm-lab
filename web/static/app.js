/* =========================================================
   PCM LAB · 浏览器端交互与绘图
   ---------------------------------------------------------
   仿真核心在 Python（sim.py）中完成：
   页面只负责把参数发给 /api/simulate，再把 Python 返回的
   采样点、重建曲线、频谱与文案绘制成可交互的图表。
   ========================================================= */
(function () {
  'use strict';

  // ---------- 基础工具 ----------
  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));
  const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const COLORS = {
    teal: '#129b8c',
    tealSoft: '#86d2c9',
    indigo: '#6d5dfc',
    amber: '#e39a2e',
    violet: '#9b87f5',
    pink: '#e857a0',
    slate: '#a6adbb',
    grid: '#eef1f6',
    gridSoft: '#f0f2f7',
    zero: '#dfe4ee',
    tick: '#8c97ab',
    unit: '#9aa4b6'
  };

  const UNIT_BY_PARAM = {
    f0: 'Hz',
    A: '',
    fs: 'Hz',
    bits: 'bit'
  };

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const drawerMedia = window.matchMedia('(max-width: 1060px)');

  const state = {
    config: null,
    ranges: null,
    presets: null,
    defaults: null,
    configReady: false,
    params: null,
    activePreset: null,
    view: 'waves',
    playing: true,
    sheetOpen: false,
    scanPhase: 0
  };

  let currentPayload = null;
  let currentModel = null;
  let chartScanTargets = {};
  let requestVersion = 0;
  let requestInFlight = false;
  let resizeQueued = false;
  let lastFrameTime = null;
  let toastTimer = null;
  let editingToken = null;

  // ---------- DOM 引用 ----------
  const els = {
    sidebar: $('#sidebar'),
    sheetClose: $('#sheet-close'),
    topbar: $('.topbar'),
    main: $('.main'),
    fab: $('#param-fab'),
    fabSummary: $('#fab-summary'),
    scrim: $('#scrim'),
    toast: $('#toast'),
    backendAlert: $('#backend-alert'),
    retrySim: $('#retry-sim'),
    tabs: $$('.view-tab'),
    tablist: $('.view-tabs'),
    views: [$('#view-waves'), $('#view-code')],

    ranges: {
      f0: $('#range-f0'),
      A: $('#range-A'),
      fs: $('#range-fs'),
      bits: $('#range-bits')
    },
    outputs: {
      f0: $('#val-f0'),
      A: $('#val-A'),
      fs: $('#val-fs'),
      bits: $('#val-bits')
    },
    waveButtons: $$('[data-wave]'),
    lawButtons: $$('[data-law]'),
    signalNote: $('#signal-note'),
    samplingNote: $('#sampling-note'),
    quantNote: $('#quant-note'),
    runBadge: $('#run-badge'),
    runLabel: $('#run-label'),
    playBtn: $('#btn-play'),
    playIcon: $('#play-icon'),
    playLabel: $('#play-label'),
    resetBtn: $('#btn-reset'),
    fitBanner: $('#fit-banner'),
    fitIcon: $('#fit-icon'),
    fitText: $('#fit-text'),
    hintText: $('#hint-text'),
    metricRatio: $('#metric-ratio'),
    metricLevels: $('#metric-levels'),
    metricSqnr: $('#metric-sqnr'),
    metricRmse: $('#metric-rmse'),
    metricBitrate: $('#metric-bitrate'),

    presetButtons: $$('[data-preset]'),

    pipeSignal: $('#pipe-signal'),
    pipeSampling: $('#pipe-sampling'),
    pipeQuant: $('#pipe-quant'),
    pipeEncode: $('#pipe-encode'),
    pipeRecon: $('#pipe-recon'),

    sampleStatus: $('#sample-status'),
    sampleStatusText: $('#sample-status-text'),
    sampleCount: $('#sample-count'),
    bitline: $('#bitline'),
    pcmLabel: $('.pcm-foot .foot-label'),
    reconRmse: $('#recon-rmse'),
    reconNote: $('#recon-note'),
    spectrumStatus: $('#spectrum-status'),
    spectrumStatusText: $('#spectrum-status-text'),
    nyquistChip: $('#nyquist-chip'),

    charts: {
      sample: $('#chart-sample'),
      quant: $('#chart-quant'),
      recon: $('#chart-recon'),
      spectrum: $('#chart-spectrum')
    },

    codeLines: $('#code-lines'),
    codeScroll: $('#code-scroll'),
    rtStatus: $('#rt-status'),
    rtSqnr: $('#rt-sqnr'),
    rtBitrate: $('#rt-bitrate'),
    rtRmse: $('#rt-rmse'),
    runtimeBits: $('#runtime-bits'),
    runtimeCodeNote: $('#runtime-code-note'),
    runtimeTableBody: $('#runtime-table-body'),
    runtimeNote: $('#runtime-note'),

    gotoCodeButtons: $$('[data-goto-code]'),
    gotoWavesButtons: $$('[data-goto-waves]'),
    pipeButtons: $$('.pipe-node[data-target]')
  };

  // ---------- 参数清洗与预设 ----------
  function formatParamValue(param, value) {
    const def = state.ranges && state.ranges[param];
    if (!def) return String(value);
    if (param === 'bits') return String(Math.round(Number(value)));
    return Number(value).toFixed(def.decimals);
  }

  function roundToStep(value, step, decimals) {
    return Number((Math.round(value / step) * step).toFixed(decimals));
  }

  function sanitizeParams(raw) {
    if (!state.ranges) return Object.assign({}, raw);
    const ranges = state.ranges;
    const defaults = state.defaults;

    const number = (value, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const wave = raw && raw.wave === 'composite' ? 'composite' : 'sine';
    const law = raw && raw.law === 'mu-law' ? 'mu-law' : 'uniform';

    let f0 = clamp(number(raw && raw.f0, defaults.f0), ranges.f0.min, ranges.f0.max);
    let A = clamp(number(raw && raw.A, defaults.A), ranges.A.min, ranges.A.max);
    let fs = clamp(number(raw && raw.fs, defaults.fs), ranges.fs.min, ranges.fs.max);
    let bits = Math.round(clamp(number(raw && raw.bits, defaults.bits), ranges.bits.min, ranges.bits.max));

    f0 = roundToStep(f0, ranges.f0.step, ranges.f0.decimals);
    A = roundToStep(A, ranges.A.step, ranges.A.decimals);
    fs = roundToStep(fs, ranges.fs.step, ranges.fs.decimals);
    bits = clamp(bits, ranges.bits.min, ranges.bits.max);
    f0 = clamp(f0, ranges.f0.min, ranges.f0.max);
    A = clamp(A, ranges.A.min, ranges.A.max);
    fs = clamp(fs, ranges.fs.min, ranges.fs.max);

    return { wave, f0, A, fs, bits, law };
  }

  function paramsEqual(a, b) {
    return a.wave === b.wave && a.law === b.law && a.bits === b.bits &&
      Math.abs(a.f0 - b.f0) < 1e-9 &&
      Math.abs(a.A - b.A) < 1e-9 &&
      Math.abs(a.fs - b.fs) < 1e-9;
  }

  function findMatchingPreset(params) {
    if (!state.presets) return null;
    return Object.keys(state.presets).find((key) => paramsEqual(state.presets[key], params)) || null;
  }

  // ---------- 后端通信 ----------
  function setBackendError(visible) {
    if (!els.backendAlert) return;
    els.backendAlert.hidden = !visible;
  }

  function buildQuery(params) {
    return new URLSearchParams({
      wave: params.wave,
      f0: Number(params.f0).toFixed(2),
      A: Number(params.A).toFixed(2),
      fs: Number(params.fs).toFixed(1),
      bits: String(params.bits),
      law: params.law
    }).toString();
  }

  function applyPayload(payload) {
    if (!payload || !payload.model || !payload.params) return;
    const params = sanitizeParams(payload.params);
    state.params = params;
    state.activePreset = payload.active_preset;
    currentPayload = payload;
    currentModel = Object.assign({}, payload.model, { params });

    refreshControls();
    renderSidebarTexts(payload.ui.sidebar);
    renderPipeline(payload.ui.pipeline);
    renderPresetState();
    renderWaveTexts(payload.ui.cards, payload.ui.runtime, currentModel);
    renderCode(payload.code_html);
    renderRuntime(payload.ui.runtime, currentModel);
    syncPlaybackUI();

    if (state.view === 'waves') {
      drawCharts(currentModel);
      updateScan();
    }
    setBackendError(false);
  }

  function requestModel() {
    if (!state.configReady) return;
    requestVersion += 1;
    if (requestInFlight) return;
    drainRequests();
  }

  async function drainRequests() {
    requestInFlight = true;
    try {
      while (true) {
        const version = requestVersion;
        const params = Object.assign({}, state.params);
        let payload;

        try {
          const response = await fetch('api/simulate?' + buildQuery(params), {
            cache: 'no-store',
            headers: { Accept: 'application/json' }
          });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          payload = await response.json();
        } catch (error) {
          if (version === requestVersion) setBackendError(true);
          break;
        }

        if (version === requestVersion) {
          applyPayload(payload);
          break;
        }
        // 拖动过程中参数又变了：丢弃旧结果，立即请求最新参数。
      }
    } finally {
      requestInFlight = false;
    }
  }

  async function fetchInitialModel() {
    try {
      const response = await fetch('api/simulate', {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const payload = await response.json();
      if (!payload.config) throw new Error('配置缺失');
      setupConfig(payload.config);
      requestVersion = 0;
      applyPayload(payload);
      setBackendError(false);
    } catch (error) {
      setBackendError(true);
    }
  }

  function setupConfig(config) {
    state.config = config;
    state.ranges = config.ranges;
    state.presets = config.presets;
    state.defaults = config.defaults;
    state.configReady = true;
  }

  // ---------- 本地控件同步 ----------
  function refreshControls() {
    const p = state.params;
    if (!p || !state.ranges) return;

    ['f0', 'A', 'fs', 'bits'].forEach((key) => {
      const range = els.ranges[key];
      const output = els.outputs[key];
      const def = state.ranges[key];
      const value = Number(p[key]);

      if (range) {
        if (Math.abs(Number(range.value) - value) > 1e-9) range.value = String(value);
        const percent = clamp(((value - def.min) / (def.max - def.min)) * 100, 0, 100);
        range.style.setProperty('--pct', percent.toFixed(2) + '%');
      }
      if (output) {
        const text = formatParamValue(key, value);
        const unit = UNIT_BY_PARAM[key];
        output.innerHTML = unit ? `${text} <small>${unit}</small>` : text;
      }
    });

    els.waveButtons.forEach((button) => {
      const active = button.dataset.wave === p.wave;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    els.lawButtons.forEach((button) => {
      const active = button.dataset.law === p.law;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const fmax = p.f0 * (p.wave === 'sine' ? 1 : 3);
    els.signalNote.textContent = p.wave === 'sine' ? '单频正弦' : '基波 + 2、3 次谐波';
    els.samplingNote.innerHTML = `f<sub>max</sub> = ${fmax.toFixed(2)} Hz`;
    els.quantNote.textContent = p.law === 'mu-law' ? 'μ律压扩 · μ = 255' : '均匀量化';
    els.fabSummary.textContent = `fs ${p.fs.toFixed(1)} Hz · ${p.bits} bit`;

    renderPresetState();
    syncPlaybackUI();
  }

  function renderPresetState() {
    els.presetButtons.forEach((button) => {
      const active = button.dataset.preset === state.activePreset;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  // ---------- 文案渲染（文案均由 Python 返回） ----------
  function renderSidebarTexts(side) {
    if (!side) return;

    els.signalNote.textContent = side.signal_note;
    els.samplingNote.innerHTML = side.sampling_note_html;
    els.quantNote.textContent = side.quant_note;
    els.fabSummary.textContent = side.fab_summary;

    els.fitBanner.dataset.state = side.fit_state;
    els.fitText.textContent = side.fit_text;
    els.fitIcon.setAttribute('href', side.fit_icon === 'check' ? '#i-check' : '#i-alert');

    els.metricRatio.textContent = side.metric_ratio;
    els.metricRatio.classList.toggle('is-warn', side.ratio_state === 'warn');
    els.metricRatio.classList.toggle('is-caution', side.ratio_state === 'caution');
    els.metricLevels.textContent = side.metric_levels;
    els.metricSqnr.textContent = side.metric_sqnr;
    els.metricRmse.textContent = side.metric_rmse;
    els.metricBitrate.textContent = side.metric_bitrate;
    els.hintText.textContent = side.hint;
  }

  function renderPipeline(pipeline) {
    if (!pipeline) return;
    els.pipeSignal.textContent = pipeline.signal;
    els.pipeSampling.textContent = pipeline.sampling;
    els.pipeQuant.textContent = pipeline.quant;
    els.pipeEncode.textContent = pipeline.encode;
    els.pipeRecon.textContent = pipeline.recon;
  }

  function renderWaveTexts(cards, runtime, model) {
    if (!cards) return;

    els.sampleStatus.dataset.state = cards.sample_state;
    els.sampleStatusText.textContent = cards.sample_status;
    els.sampleCount.textContent = cards.sample_count;

    const words = model.samples.slice(0, 6);
    els.bitline.innerHTML = words.map((sample) => (
      `<span class="bit-word" title="第 ${sample.k + 1} 个采样点">${sample.code}</span>`
    )).join('');
    els.bitline.setAttribute('aria-label', `前 ${words.length} 个采样点的二进制码字`);
    els.pcmLabel.textContent = cards.pcm_label;

    els.reconRmse.textContent = cards.recon_rmse;
    els.reconNote.textContent = cards.recon_note;

    els.spectrumStatus.dataset.state = cards.spectrum_state;
    els.spectrumStatusText.textContent = cards.spectrum_status;
    els.nyquistChip.textContent = cards.nyquist_chip;

    els.charts.sample.setAttribute('aria-label', cards.aria_sample);
    els.charts.quant.setAttribute('aria-label', cards.aria_quant);
    els.charts.recon.setAttribute('aria-label', cards.aria_recon);
    els.charts.spectrum.setAttribute('aria-label', cards.aria_spectrum);
  }

  function renderCode(codeHtml) {
    els.codeLines.innerHTML = codeHtml || '';
  }

  function renderRuntime(runtime, model) {
    if (!runtime) return;

    els.rtStatus.textContent = runtime.status;
    els.rtStatus.dataset.state = runtime.status_state;
    els.rtSqnr.innerHTML = runtime.sqnr_html;
    els.rtBitrate.innerHTML = runtime.bitrate_html;
    els.rtRmse.textContent = runtime.rmse;
    els.runtimeCodeNote.textContent = runtime.code_note;
    els.runtimeNote.textContent = runtime.note;

    const words = model.samples.slice(0, 6);
    els.runtimeBits.innerHTML = words.map((sample) => (
      `<div class="bit-group" title="采样点 n=${sample.k} · 码字 ${sample.code}">
        <div class="bit-row">${sample.code.split('').map((bit) => (
          `<span class="bit-cell${bit === '1' ? ' is-one' : ''}">${bit}</span>`
        )).join('')}</div>
        <span class="bit-index">n=${sample.k}</span>
      </div>`
    )).join('');

    els.runtimeTableBody.innerHTML = model.samples.slice(0, 5).map((sample) => (
      `<tr><td>${sample.k}</td><td>${Number(sample.t).toFixed(3)}</td><td>${Number(sample.x).toFixed(3)}</td><td>${Number(sample.q).toFixed(3)}</td></tr>`
    )).join('');
  }

  // ---------- 播放状态 ----------
  function syncPlaybackUI() {
    const paused = !state.playing;
    els.runBadge.classList.toggle('is-paused', paused);
    els.runLabel.textContent = paused ? '已暂停' : '运行中';
    els.playBtn.classList.toggle('is-paused', paused);
    els.playBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    els.playBtn.setAttribute('aria-label', paused ? '继续仿真动画' : '暂停仿真动画');
    els.playIcon.setAttribute('href', paused ? '#i-play' : '#i-pause');
    els.playLabel.textContent = paused ? '继续' : '暂停';
  }

  // ---------- Toast ----------
  function showToast(message) {
    if (!message) return;
    window.clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.classList.add('is-visible');
    toastTimer = window.setTimeout(() => {
      els.toast.classList.remove('is-visible');
    }, 2300);
  }

  // ---------- 图表坐标与基础 SVG ----------
  function niceStep(range, targetTicks) {
    if (!(range > 0)) return 1;
    const raw = range / Math.max(2, targetTicks);
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const normalised = raw / magnitude;
    let nice;
    if (normalised <= 1.2) nice = 1;
    else if (normalised <= 2.2) nice = 2;
    else if (normalised <= 5.5) nice = 5;
    else nice = 10;
    return nice * magnitude;
  }

  function tickDecimals(step) {
    const serialised = String(Number(step.toPrecision(6)));
    if (serialised.includes('e-')) return Math.min(6, Number(serialised.split('e-')[1]));
    const dot = serialised.indexOf('.');
    return dot < 0 ? 0 : Math.min(6, serialised.length - dot - 1);
  }

  function getTicks(min, max, targetTicks) {
    const step = niceStep(max - min, targetTicks);
    const start = Math.ceil((min - 1e-9) / step) * step;
    const values = [];
    for (let value = start, guard = 0; value <= max + step * 1e-6 && guard < 20; value += step, guard++) {
      values.push(Number(value.toFixed(8)));
    }
    if (!values.length) values.push(min);
    return { values, step };
  }

  function formatTickLabel(value, step) {
    if (Math.abs(value) < 1e-9) return '0';
    return value.toFixed(tickDecimals(step));
  }

  function formatYAmplitude(value) {
    if (Math.abs(value) < 1e-9) return '0';
    return (value < 0 ? '−' : '') + Math.abs(value).toFixed(2);
  }

  function chartTargetTicks(container) {
    return container.clientWidth < 430 ? 5 : 6;
  }

  function openChart(container, name, config) {
    const width = Math.round(container.clientWidth);
    const height = Math.round(container.clientHeight);
    if (width < 80 || height < 80) return null;

    const compact = width < 430;
    const pad = { l: compact ? 36 : 42, r: 12, t: 24, b: 26 };
    const plotW = width - pad.l - pad.r;
    const plotH = height - pad.t - pad.b;
    const bottom = pad.t + plotH;
    const xMin = config.xMin;
    const xMax = config.xMax;
    const sx = (x) => pad.l + ((x - xMin) / (xMax - xMin)) * plotW;
    const sy = (y) => pad.t + (1 - (y - config.yMin) / (config.yMax - config.yMin)) * plotH;

    const base = [];
    base.push(`<rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}" rx="9" fill="#fcfcff"/>`);
    if (typeof config.background === 'function') {
      base.push(config.background({ sx, sy, pad, plotW, plotH, bottom }));
    }

    config.yTicks.forEach((tickValue, index) => {
      const y = sy(tickValue);
      const isZero = Math.abs(tickValue) < 1e-9;
      base.push(`<line x1="${pad.l}" y1="${y.toFixed(2)}" x2="${(pad.l + plotW).toFixed(2)}" y2="${y.toFixed(2)}" stroke="${isZero && config.zeroLine ? COLORS.zero : COLORS.grid}" stroke-width="1"/>`);
      base.push(`<text x="${(pad.l - 7).toFixed(2)}" y="${(y + 3.2).toFixed(2)}" text-anchor="end" fill="${COLORS.tick}" font-size="10" font-weight="500">${config.yLabels[index]}</text>`);
    });

    config.xTicks.values.forEach((tickValue) => {
      const x = sx(tickValue);
      base.push(`<line x1="${x.toFixed(2)}" y1="${pad.t}" x2="${x.toFixed(2)}" y2="${bottom}" stroke="${COLORS.gridSoft}" stroke-width="1"/>`);
      let anchor = 'middle';
      if (Math.abs(tickValue - xMin) < 1e-9) anchor = 'start';
      else if (Math.abs(tickValue - xMax) < 1e-9) anchor = 'end';
      base.push(`<text x="${x.toFixed(2)}" y="${height - 8}" text-anchor="${anchor}" fill="${COLORS.tick}" font-size="10" font-weight="500">${formatTickLabel(tickValue, config.xTicks.step)}</text>`);
    });

    base.push(`<text x="${pad.l}" y="13" text-anchor="start" fill="${COLORS.unit}" font-size="9.5" font-weight="600" letter-spacing=".03em">${config.yUnit}</text>`);
    base.push(`<text x="${(width - pad.r).toFixed(2)}" y="13" text-anchor="end" fill="${COLORS.unit}" font-size="9.5" font-weight="600" letter-spacing=".03em">${config.xUnit}</text>`);

    const body = [];
    const clipId = `clip-${name}`;

    return {
      width,
      height,
      pad,
      plotW,
      plotH,
      bottom,
      sx,
      sy,
      add(markup) {
        body.push(markup);
      },
      finish(scan) {
        let scanMarkup = '';
        if (scan) {
          const initialX = sx(scan.x).toFixed(2);
          const initialY = sy(scan.y).toFixed(2);
          scanMarkup = `<g class="scan-group" aria-hidden="true">
            <line class="scan-line" x1="${initialX}" y1="${pad.t}" x2="${initialX}" y2="${bottom}" stroke="#6d5dfc" stroke-width="1" stroke-opacity=".3"/>
            <circle class="scan-dot" cx="${initialX}" cy="${initialY}" r="4" fill="#6d5dfc" stroke="#fff" stroke-width="2"/>
          </g>`;
        }

        container.innerHTML = `<svg xmlns="${SVG_NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true" focusable="false">
          <defs><clipPath id="${clipId}"><rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}" rx="9"/></clipPath></defs>
          ${base.join('')}
          <g clip-path="url(#${clipId})">${body.join('')}${scanMarkup}</g>
        </svg>`;

        if (scan) {
          chartScanTargets[name] = {
            line: $('.scan-line', container),
            dot: $('.scan-dot', container),
            sx,
            sy,
            valueAt: scan.valueAt
          };
        }
      }
    };
  }

  function timeChartBase(container, name, model) {
    const A = model.params.A;
    const yA = A * 1.14;
    return openChart(container, name, {
      xMin: 0,
      xMax: model.T,
      yMin: -yA,
      yMax: yA,
      xTicks: getTicks(0, model.T, chartTargetTicks(container)),
      yTicks: [-A, -A / 2, 0, A / 2, A],
      yLabels: [-A, -A / 2, 0, A / 2, A].map(formatYAmplitude),
      yUnit: '幅度',
      xUnit: 't / s',
      zeroLine: true
    });
  }

  function analogAtTime(model, t) {
    const curve = model.analog_curve;
    if (!curve || !curve.t || !curve.t.length) return 0;
    const last = curve.t.length - 1;
    const position = clamp(t / model.T, 0, 1) * last;
    const lower = Math.floor(position);
    const upper = Math.min(last, lower + 1);
    const fraction = position - lower;
    return curve.x[lower] * (1 - fraction) + curve.x[upper] * fraction;
  }

  function analogPath(model, chart) {
    const curve = model.analog_curve;
    let path = '';
    for (let i = 0; i < curve.t.length; i++) {
      path += (i === 0 ? 'M' : 'L') + chart.sx(curve.t[i]).toFixed(2) + ' ' + chart.sy(curve.x[i]).toFixed(2);
    }
    return path;
  }

  function buildHoldPath(model, chart, valueOf) {
    let d = `M${chart.sx(0).toFixed(2)} ${chart.sy(valueOf(0)).toFixed(2)}`;
    for (let k = 0; k < model.N - 1; k++) {
      const nextTime = Math.min(model.T, (k + 1) * model.Ts);
      d += `H${chart.sx(nextTime).toFixed(2)}V${chart.sy(valueOf(nextTime)).toFixed(2)}`;
    }
    const lastSampleTime = Math.min(model.T, (model.N - 1) * model.Ts);
    if (lastSampleTime < model.T - 1e-9) d += `H${chart.sx(model.T).toFixed(2)}`;
    return d;
  }

  // ---------- 四张图 ----------
  function drawSampleChart(container, model) {
    const chart = timeChartBase(container, 'sample', model);
    if (!chart) return;
    const count = model.N;
    const stemTiny = count > 120;
    const stemSmall = count > 70;

    let stems = '';
    for (const sample of model.samples) {
      stems += `<line x1="${chart.sx(sample.t).toFixed(2)}" y1="${chart.sy(0).toFixed(2)}" x2="${chart.sx(sample.t).toFixed(2)}" y2="${chart.sy(sample.x).toFixed(2)}" stroke="${COLORS.indigo}" stroke-width="${stemTiny ? 0.8 : stemSmall ? 1 : 1.2}" stroke-opacity="${stemTiny ? 0.24 : stemSmall ? 0.32 : 0.42}" stroke-linecap="round"/>`;
    }
    chart.add(stems);
    chart.add(`<path d="${analogPath(model, chart)}" fill="none" stroke="${COLORS.teal}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`);

    const radius = stemTiny ? 1.7 : stemSmall ? 2.2 : 3.1;
    const dotStroke = stemTiny ? 0.6 : stemSmall ? 0.8 : 1.4;
    let dots = '';
    for (const sample of model.samples) {
      dots += `<circle cx="${chart.sx(sample.t).toFixed(2)}" cy="${chart.sy(sample.x).toFixed(2)}" r="${radius}" fill="${COLORS.indigo}" stroke="#fff" stroke-width="${dotStroke}"/>`;
    }
    chart.add(dots);

    const valueAt = (t) => analogAtTime(model, t);
    const currentTime = state.scanPhase * model.T;
    chart.finish({ x: currentTime, y: valueAt(currentTime), valueAt });
  }

  function drawQuantChart(container, model) {
    const chart = timeChartBase(container, 'quant', model);
    if (!chart) return;
    const p = model.params;

    if (p.law === 'uniform' && model.L <= 8) {
      for (let level = 0; level < model.L; level++) {
        const y = chart.sy(-p.A + (level + 0.5) * model.delta);
        chart.add(`<line x1="${chart.pad.l}" y1="${y.toFixed(2)}" x2="${(chart.pad.l + chart.plotW).toFixed(2)}" y2="${y.toFixed(2)}" stroke="#f0d9b5" stroke-width="1" stroke-dasharray="2 5"/>`);
      }
    }

    chart.add(`<path d="${analogPath(model, chart)}" fill="none" stroke="${COLORS.slate}" stroke-width="1.6" stroke-dasharray="4 4" stroke-linecap="round"/>`);

    const holdValueAt = (t) => {
      const index = clamp(Math.floor((t + 1e-9) / model.Ts), 0, model.N - 1);
      return model.samples[index].q;
    };
    chart.add(`<path d="${buildHoldPath(model, chart, holdValueAt)}" fill="none" stroke="${COLORS.amber}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>`);

    if (model.N <= 80) {
      let dots = '';
      for (const sample of model.samples) {
        dots += `<circle cx="${chart.sx(sample.t).toFixed(2)}" cy="${chart.sy(sample.q).toFixed(2)}" r="${model.N > 45 ? 2.2 : 2.8}" fill="${COLORS.amber}" stroke="#fff" stroke-width="1.2"/>`;
      }
      chart.add(dots);
    }

    const currentTime = state.scanPhase * model.T;
    chart.finish({ x: currentTime, y: holdValueAt(currentTime), valueAt: holdValueAt });
  }

  function drawReconChart(container, model) {
    const chart = timeChartBase(container, 'recon', model);
    if (!chart) return;

    const holdValueAt = (t) => {
      const index = clamp(Math.floor((t + 1e-9) / model.Ts), 0, model.N - 1);
      return model.samples[index].q;
    };
    chart.add(`<path d="${buildHoldPath(model, chart, holdValueAt)}" fill="none" stroke="${COLORS.tealSoft}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity=".95"/>`);
    chart.add(`<path d="${analogPath(model, chart)}" fill="none" stroke="${COLORS.slate}" stroke-width="1.6" stroke-dasharray="4 4" stroke-linecap="round"/>`);

    const grid = model.recon_grid;
    let reconstructed = '';
    for (let i = 0; i <= grid; i++) {
      const t = (model.T * i) / grid;
      reconstructed += (i === 0 ? 'M' : 'L') + chart.sx(t).toFixed(2) + ' ' + chart.sy(model.recon[i]).toFixed(2);
    }
    chart.add(`<path d="${reconstructed}" fill="none" stroke="${COLORS.teal}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`);

    const reconAt = (t) => {
      const index = Math.round(clamp(t / model.T, 0, 1) * grid);
      return model.recon[index];
    };
    const currentTime = state.scanPhase * model.T;
    chart.finish({ x: currentTime, y: reconAt(currentTime), valueAt: reconAt });
  }

  function drawSpectrumChart(container, model) {
    const p = model.params;
    const { xmax, entries } = model.spectrum;
    const xTicks = getTicks(0, xmax, chartTargetTicks(container));
    const nyquist = p.fs / 2;

    const chart = openChart(container, 'spectrum', {
      xMin: 0,
      xMax: xmax,
      yMin: -0.06,
      yMax: 1.09,
      xTicks,
      yTicks: [0, 0.5, 1],
      yLabels: ['0', '0.5', '1'],
      yUnit: '相对幅度',
      xUnit: 'f / Hz',
      zeroLine: false,
      background({ sx, pad, plotH }) {
        const xNyq = sx(nyquist);
        return `<rect x="${pad.l}" y="${pad.t}" width="${Math.max(0, xNyq - pad.l).toFixed(2)}" height="${plotH}" fill="${COLORS.teal}" fill-opacity=".045"/>
          <line x1="${xNyq.toFixed(2)}" y1="${pad.t}" x2="${xNyq.toFixed(2)}" y2="${(pad.t + plotH).toFixed(2)}" stroke="#cbd1de" stroke-width="1" stroke-dasharray="3 4"/>`;
      }
    });
    if (!chart) return;

    const xNyq = chart.sx(nyquist);
    let nyquistAnchor = 'middle';
    if (xNyq < chart.pad.l + 20) nyquistAnchor = 'start';
    else if (xNyq > chart.width - chart.pad.r - 24) nyquistAnchor = 'end';
    chart.add(`<text x="${xNyq.toFixed(2)}" y="${(chart.pad.t + 13).toFixed(2)}" text-anchor="${nyquistAnchor}" fill="#8e98aa" font-size="9.5" font-weight="600" stroke="#fff" stroke-width="3" stroke-linejoin="round" paint-order="stroke">fs / 2</text>`);

    const eps = 1e-7;
    const baseY = chart.sy(0);
    const stem = (freq, amplitude, color, width, opacity, radius) => {
      const x = chart.sx(freq).toFixed(2);
      const y = chart.sy(amplitude).toFixed(2);
      return `<line x1="${x}" y1="${baseY.toFixed(2)}" x2="${x}" y2="${y}" stroke="${color}" stroke-width="${width}" stroke-opacity="${opacity}" stroke-linecap="round"/><circle cx="${x}" cy="${y}" r="${radius}" fill="${color}" fill-opacity="${opacity}"/>`;
    };

    // 1) 带外镜像
    for (const entry of entries) {
      if (entry.image > eps && entry.base <= eps && entry.alias <= eps) {
        chart.add(stem(entry.f, entry.image, COLORS.violet, 1.7, 0.8, 2.7));
      }
    }
    // 2) 落入通带的镜像；若与基带同频，用粉色光晕标出重叠
    for (const entry of entries) {
      if (entry.alias > eps) {
        const x = chart.sx(entry.f).toFixed(2);
        const y = chart.sy(entry.alias).toFixed(2);
        const hasBase = entry.base > eps;
        chart.add(`<line x1="${x}" y1="${baseY.toFixed(2)}" x2="${x}" y2="${y}" stroke="${COLORS.pink}" stroke-width="${hasBase ? 8 : 2.4}" stroke-opacity="${hasBase ? 0.16 : 0.94}" stroke-linecap="round"/>`);
        chart.add(`<circle cx="${x}" cy="${y}" r="${hasBase ? 7 : 3.4}" fill="${COLORS.pink}" fill-opacity="${hasBase ? 0.2 : 0.94}"/>`);
      }
    }
    // 3) 基带谱线
    for (const entry of entries) {
      if (entry.base > eps) {
        chart.add(stem(entry.f, entry.base, COLORS.teal, 2.7, 0.98, 4));
      }
    }

    chart.finish();
  }

  function drawCharts(model) {
    chartScanTargets = {};
    if (state.view !== 'waves' || !model) return;
    drawSampleChart(els.charts.sample, model);
    drawQuantChart(els.charts.quant, model);
    drawReconChart(els.charts.recon, model);
    drawSpectrumChart(els.charts.spectrum, model);
  }

  function updateScan() {
    if (!currentModel) return;
    const t = state.scanPhase * currentModel.T;
    Object.keys(chartScanTargets).forEach((key) => {
      const target = chartScanTargets[key];
      if (!target || !target.line || !target.dot) return;
      const x = target.sx(t).toFixed(2);
      const y = target.sy(target.valueAt(t)).toFixed(2);
      target.line.setAttribute('x1', x);
      target.line.setAttribute('x2', x);
      target.dot.setAttribute('cx', x);
      target.dot.setAttribute('cy', y);
    });
  }

  function scheduleScanFrame(now) {
    if (lastFrameTime == null) lastFrameTime = now;
    const delta = Math.min(100, now - lastFrameTime);
    lastFrameTime = now;

    if (state.playing && state.view === 'waves' && !prefersReducedMotion && !document.hidden) {
      state.scanPhase = (state.scanPhase + delta / 7600) % 1;
      updateScan();
    }
    window.requestAnimationFrame(scheduleScanFrame);
  }

  // ---------- 参数应用与请求 ----------
  function applyLocalParams(patch) {
    if (!state.configReady) return;
    const next = sanitizeParams(Object.assign({}, state.params, patch));
    state.params = next;
    state.activePreset = findMatchingPreset(next);
    refreshControls();
    requestModel();
  }

  // ---------- 代码编辑与枚举切换 ----------
  function selectTokenText(token) {
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(token);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function restoreTokenText(token) {
    const param = token.dataset.param;
    if (!state.params || !param) return;
    token.textContent = formatParamValue(param, state.params[param]);
  }

  function formatRange(def) {
    if (def.decimals === 0) return `${def.min}–${def.max}`;
    return `${def.min.toFixed(def.decimals)}–${def.max.toFixed(def.decimals)}`;
  }

  function commitCodeEdit(token) {
    const param = token.dataset.param;
    if (!param || !state.ranges) return;

    const rawText = token.textContent.replace(/\s+/g, '').replace(',', '.');
    const parsed = Number(rawText);
    if (!rawText || !Number.isFinite(parsed)) {
      showToast('请输入有效数字');
      restoreTokenText(token);
      return;
    }

    const def = state.ranges[param];
    let value = parsed;
    let message = '';

    if (param === 'bits' && !Number.isInteger(value)) {
      value = Math.round(value);
      message = '量化位数需为整数，已取整';
    }

    if (value < def.min) {
      value = def.min;
      message = `${def.shortName} 已限制在 ${formatRange(def)}`;
    } else if (value > def.max) {
      value = def.max;
      message = `${def.shortName} 已限制在 ${formatRange(def)}`;
    }

    if (param !== 'bits') {
      value = roundToStep(value, def.step, def.decimals);
      value = clamp(value, def.min, def.max);
    } else {
      value = clamp(Math.round(value), def.min, def.max);
    }

    if (message) showToast(message);
    applyLocalParams({ [param]: value });
  }

  function cycleCodeChoice(cycle) {
    if (!state.configReady) return;
    if (cycle === 'wave') {
      applyLocalParams({ wave: state.params.wave === 'sine' ? 'composite' : 'sine' });
    } else if (cycle === 'law') {
      applyLocalParams({ law: state.params.law === 'uniform' ? 'mu-law' : 'uniform' });
    }
  }

  // ---------- 视图切换与滚动 ----------
  function scrollToTop() {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion ? 'auto' : 'smooth' });
  }

  function setView(view, options) {
    const opts = options || {};
    if (view !== 'waves' && view !== 'code') return;
    if (state.view === view && !opts.force) {
      if (opts.scroll) scrollToTop();
      return;
    }
    state.view = view;
    document.body.dataset.view = view;
    els.views.forEach((section) => {
      const active = section.id === `view-${view}`;
      section.hidden = !active;
      section.classList.toggle('is-active', active);
    });
    els.tabs.forEach((tab) => {
      const active = tab.dataset.view === view;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    });

    if (view === 'waves') {
      window.requestAnimationFrame(() => {
        if (currentModel) {
          drawCharts(currentModel);
          updateScan();
        }
      });
    }
    if (opts.scroll) scrollToTop();
  }

  function focusAdjacentTab(direction) {
    const currentIndex = els.tabs.findIndex((tab) => tab.dataset.view === state.view);
    let nextIndex = currentIndex + direction;
    if (nextIndex < 0) nextIndex = els.tabs.length - 1;
    if (nextIndex >= els.tabs.length) nextIndex = 0;
    const nextTab = els.tabs[nextIndex];
    nextTab.focus();
    setView(nextTab.dataset.view);
  }

  function scrollToCard(id) {
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
    target.classList.remove('is-flash');
    void target.offsetWidth;
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 1100);
  }

  // ---------- 手机参数抽屉 ----------
  function lockBackgroundForSheet(locked) {
    document.documentElement.classList.toggle('params-open', locked);
    document.body.classList.toggle('params-open', locked);
    if (els.main) els.main.inert = locked;
    if (els.topbar) els.topbar.inert = locked;
    if (els.fab) els.fab.inert = locked;
  }

  function openSheet() {
    if (!drawerMedia.matches || state.sheetOpen) return;
    state.sheetOpen = true;
    els.sidebar.inert = false;
    els.sidebar.classList.add('is-open');
    els.sidebar.setAttribute('role', 'dialog');
    els.sidebar.setAttribute('aria-modal', 'true');
    els.sidebar.setAttribute('aria-labelledby', 'side-title');
    els.fab.setAttribute('aria-expanded', 'true');
    lockBackgroundForSheet(true);
    window.setTimeout(() => {
      if (state.sheetOpen) els.sheetClose.focus({ preventScroll: true });
    }, 60);
  }

  function closeSheet(options) {
    const opts = options || {};
    if (!state.sheetOpen && !opts.force) return;
    state.sheetOpen = false;
    els.sidebar.classList.remove('is-open');
    els.sidebar.removeAttribute('role');
    els.sidebar.removeAttribute('aria-modal');
    els.sidebar.removeAttribute('aria-labelledby');
    els.fab.setAttribute('aria-expanded', 'false');
    lockBackgroundForSheet(false);
    if (drawerMedia.matches) els.sidebar.inert = true;
    if (opts.restoreFocus !== false) {
      window.setTimeout(() => els.fab.focus({ preventScroll: true }), 40);
    }
  }

  function syncDrawerEnvironment() {
    if (drawerMedia.matches) {
      if (!state.sheetOpen) {
        els.sidebar.inert = true;
        els.sidebar.classList.remove('is-open');
        lockBackgroundForSheet(false);
      }
    } else {
      if (state.sheetOpen) closeSheet({ force: true, restoreFocus: false });
      els.sidebar.inert = false;
      els.sidebar.classList.remove('is-open');
      lockBackgroundForSheet(false);
      els.sheetClose.blur();
    }
  }

  // ---------- 事件处理 ----------
  function handleRangeInput(event) {
    if (!state.configReady) return;
    const param = event.currentTarget.dataset.param;
    const def = state.ranges[param];
    if (!def) return;
    let value = Number(event.currentTarget.value);
    if (param === 'bits') value = Math.round(value);
    applyLocalParams({ [param]: value });
  }

  function handlePresetClick(event) {
    if (!state.configReady) return;
    const key = event.currentTarget.dataset.preset;
    const preset = state.presets && state.presets[key];
    if (!preset) return;
    state.scanPhase = 0;
    applyLocalParams(preset);
  }

  function handleReset() {
    if (!state.configReady) return;
    state.scanPhase = 0;
    state.playing = true;
    applyLocalParams(state.defaults);
    syncPlaybackUI();
    showToast('已恢复默认参数');
  }

  function handlePlayToggle() {
    state.playing = !state.playing;
    syncPlaybackUI();
  }

  function bindEvents() {
    Object.keys(els.ranges).forEach((key) => {
      els.ranges[key].addEventListener('input', handleRangeInput);
    });

    els.sidebar.addEventListener('click', (event) => {
      if (!state.configReady) return;
      const waveButton = event.target.closest('[data-wave]');
      if (waveButton) {
        applyLocalParams({ wave: waveButton.dataset.wave });
        return;
      }
      const lawButton = event.target.closest('[data-law]');
      if (lawButton) applyLocalParams({ law: lawButton.dataset.law });
    });

    els.playBtn.addEventListener('click', handlePlayToggle);
    els.resetBtn.addEventListener('click', handleReset);

    els.presetButtons.forEach((button) => button.addEventListener('click', handlePresetClick));
    els.pipeButtons.forEach((button) => button.addEventListener('click', () => scrollToCard(button.dataset.target)));

    els.tabs.forEach((tab) => tab.addEventListener('click', () => setView(tab.dataset.view)));
    els.tablist.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        focusAdjacentTab(1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        focusAdjacentTab(-1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        els.tabs[0].focus();
        setView(els.tabs[0].dataset.view);
      } else if (event.key === 'End') {
        event.preventDefault();
        els.tabs[els.tabs.length - 1].focus();
        setView(els.tabs[els.tabs.length - 1].dataset.view);
      }
    });

    els.gotoCodeButtons.forEach((button) => button.addEventListener('click', () => setView('code', { scroll: true })));
    els.gotoWavesButtons.forEach((button) => button.addEventListener('click', () => setView('waves', { scroll: true })));

    els.retrySim.addEventListener('click', () => {
      if (state.configReady) requestModel();
      else fetchInitialModel();
    });

    // 代码区：高亮数值编辑 + 枚举点按切换
    els.codeLines.addEventListener('focusin', (event) => {
      const token = event.target.closest('.tok-edit');
      if (!token) return;
      editingToken = token;
      // 同步全选文本，保证点按后立即输入不会和浏览器的选区恢复竞争。
      selectTokenText(token);
    });

    els.codeLines.addEventListener('focusout', (event) => {
      const token = event.target.closest('.tok-edit');
      if (!token) return;
      if (token.dataset.cancelled === '1') {
        token.dataset.cancelled = '0';
        restoreTokenText(token);
        editingToken = null;
        return;
      }
      if (editingToken === token) editingToken = null;
      commitCodeEdit(token);
    });

    els.codeLines.addEventListener('keydown', (event) => {
      const token = event.target.closest('.tok-edit');
      if (token) {
        if (event.key === 'Enter') {
          event.preventDefault();
          token.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          token.dataset.cancelled = '1';
          token.blur();
        }
        return;
      }
      const pick = event.target.closest('.tok-pick');
      if (pick && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        cycleCodeChoice(pick.dataset.cycle);
      }
    });

    els.codeLines.addEventListener('click', (event) => {
      const pick = event.target.closest('.tok-pick');
      if (pick) cycleCodeChoice(pick.dataset.cycle);
    });

    // 手机抽屉
    els.fab.addEventListener('click', openSheet);
    els.sheetClose.addEventListener('click', () => closeSheet());
    els.scrim.addEventListener('click', () => closeSheet());
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.sheetOpen) closeSheet();
    });
    drawerMedia.addEventListener('change', syncDrawerEnvironment);

    // 图表随容器尺寸变化重绘
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        if (state.view !== 'waves' || !currentModel) return;
        if (resizeQueued) return;
        resizeQueued = true;
        window.requestAnimationFrame(() => {
          resizeQueued = false;
          drawCharts(currentModel);
          updateScan();
        });
      });
      Object.values(els.charts).forEach((chart) => observer.observe(chart));
    }

    window.addEventListener('resize', () => {
      if (state.view === 'waves' && currentModel) updateScan();
    }, { passive: true });
  }

  // ---------- 启动 ----------
  async function boot() {
    document.body.dataset.view = state.view;
    bindEvents();
    syncDrawerEnvironment();
    syncPlaybackUI();
    window.requestAnimationFrame(scheduleScanFrame);
    await fetchInitialModel();
    // 初始内容到达后再进行一次无障碍状态同步；没有模型时保持空图表并显示错误提示。
    if (state.configReady) refreshControls();
  }

  boot();
})();
