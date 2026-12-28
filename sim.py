"""PCM LAB · 模拟信号数字化仿真核心（仅使用 Python 标准库）。

核心流程：
    模拟信号 x(t) -> 采样 x[n] -> 量化 q[n] -> 编码（自然二进制） -> 理想低通重建

对外主要接口：
    get_payload(raw_params) -> dict   # 可直接 json.dumps 的完整数据
    sanitize_params(raw_params) -> dict
    PRESETS / DEFAULTS / RANGES / MU
"""

import html
import math
import re
from functools import lru_cache


# ---------------------------------------------------------------------------
# 参数、预设与常量
# ---------------------------------------------------------------------------

DEFAULTS = {
    "wave": "sine",
    "f0": 1.00,
    "A": 0.80,
    "fs": 8.0,
    "bits": 4,
    "law": "uniform",
}

RANGES = {
    "f0": {
        "min": 0.30, "max": 1.20, "step": 0.01, "decimals": 2,
        "name": "基波频率 f0", "shortName": "f0", "inputmode": "decimal",
    },
    "A": {
        "min": 0.20, "max": 1.00, "step": 0.01, "decimals": 2,
        "name": "信号幅度 A", "shortName": "A", "inputmode": "decimal",
    },
    "fs": {
        "min": 0.50, "max": 20.00, "step": 0.10, "decimals": 1,
        "name": "采样频率 fs", "shortName": "fs", "inputmode": "decimal",
    },
    "bits": {
        "min": 2, "max": 8, "step": 1, "decimals": 0,
        "name": "量化位数 n", "shortName": "n", "inputmode": "numeric",
    },
}

PRESETS = {
    "standard": {"wave": "sine", "f0": 1.00, "A": 0.80, "fs": 8.0, "bits": 4, "law": "uniform"},
    "alias": {"wave": "sine", "f0": 1.00, "A": 0.80, "fs": 1.5, "bits": 4, "law": "uniform"},
    "coarse": {"wave": "sine", "f0": 1.00, "A": 0.80, "fs": 8.0, "bits": 2, "law": "uniform"},
    "mulaw": {"wave": "sine", "f0": 1.00, "A": 0.80, "fs": 8.0, "bits": 4, "law": "mu-law"},
    "composite": {"wave": "composite", "f0": 0.80, "A": 0.80, "fs": 12.0, "bits": 6, "law": "uniform"},
    "hifi": {"wave": "sine", "f0": 1.00, "A": 0.80, "fs": 16.0, "bits": 8, "law": "uniform"},
}

CONFIG = {
    "mu": 255,
    "defaults": DEFAULTS,
    "ranges": RANGES,
    "presets": PRESETS,
}

MU = 255
TARGET_PERIODS = 3          # 观察窗口：3 个基波周期
ANALOG_GRID = 600           # 原始波形的离散点数
RECON_GRID = 480            # 重建波形的离散点数
SQNR_GRID = 900             # 量化信噪比的测量点数
RECON_MIN_GUARD = 32
RECON_MAX_GUARD = 96

# 复合波：基波 + 2、3 次谐波，归一化后峰值等于 A
COMPOSITE_TONES = (
    {"k": 1, "amp": 0.64, "phase": 0.0},
    {"k": 2, "amp": 0.28, "phase": 0.7},
    {"k": 3, "amp": 0.08, "phase": 1.4},
)


def _composite_raw(angle):
    return sum(tone["amp"] * math.sin(tone["k"] * angle + tone["phase"]) for tone in COMPOSITE_TONES)


def _composite_peak():
    peak = 0.0
    for index in range(4096):
        angle = math.tau * index / 4096
        peak = max(peak, abs(_composite_raw(angle)))
    return peak or 1.0


COMPOSITE_NORMALISER = 1.0 / _composite_peak()


# ---------------------------------------------------------------------------
# 参数清洗、格式化
# ---------------------------------------------------------------------------

def _to_number(value, fallback):
    if value is None or value == "":
        return fallback
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(number):
        return fallback
    return number


def _round_step(value, step, decimals):
    return round(round(value / step) * step, decimals)


def sanitize_params(raw_params):
    """把任意输入约束到合法范围内，保证所有入口参数一致。"""
    raw = raw_params or {}

    wave = raw.get("wave") if raw.get("wave") in ("sine", "composite") else DEFAULTS["wave"]
    law = raw.get("law") if raw.get("law") in ("uniform", "mu-law") else DEFAULTS["law"]

    f0 = clamp(_to_number(raw.get("f0"), DEFAULTS["f0"]), RANGES["f0"]["min"], RANGES["f0"]["max"])
    A = clamp(_to_number(raw.get("A"), DEFAULTS["A"]), RANGES["A"]["min"], RANGES["A"]["max"])
    fs = clamp(_to_number(raw.get("fs"), DEFAULTS["fs"]), RANGES["fs"]["min"], RANGES["fs"]["max"])
    bits = round(clamp(_to_number(raw.get("bits"), DEFAULTS["bits"]), RANGES["bits"]["min"], RANGES["bits"]["max"]))

    f0 = clean_zero(clamp(_round_step(f0, RANGES["f0"]["step"], RANGES["f0"]["decimals"]), RANGES["f0"]["min"], RANGES["f0"]["max"]))
    A = clean_zero(clamp(_round_step(A, RANGES["A"]["step"], RANGES["A"]["decimals"]), RANGES["A"]["min"], RANGES["A"]["max"]))
    fs = clean_zero(clamp(_round_step(fs, RANGES["fs"]["step"], RANGES["fs"]["decimals"]), RANGES["fs"]["min"], RANGES["fs"]["max"]))

    return {
        "wave": wave,
        "f0": f0,
        "A": A,
        "fs": fs,
        "bits": int(bits),
        "law": law,
    }


def clamp(value, minimum, maximum):
    return min(maximum, max(minimum, value))


def clean_zero(value):
    return 0.0 if abs(value) < 1e-12 else value


def params_equal(a, b):
    if a["wave"] != b["wave"] or a["law"] != b["law"] or a["bits"] != b["bits"]:
        return False
    return (
        abs(a["f0"] - b["f0"]) < 1e-9
        and abs(a["A"] - b["A"]) < 1e-9
        and abs(a["fs"] - b["fs"]) < 1e-9
    )


def find_matching_preset(params):
    for key, preset in PRESETS.items():
        if params_equal(params, preset):
            return key
    return None


def _fmt_hz(value):
    rounded = round(value, 2)
    return f"{rounded:.1f}" if abs(rounded * 10 - round(rounded * 10)) < 1e-9 else f"{rounded:.2f}"


def _fmt_ratio(value):
    if value >= 10:
        return f"{value:.0f}"
    if value >= 1:
        return f"{value:.1f}"
    return f"{value:.2f}"


def _fmt_rmse(value):
    if not math.isfinite(value):
        return "—"
    if value < 0.0001:
        return f"{value:.5f}"
    if value < 0.01:
        return f"{value:.4f}"
    return f"{value:.3f}"


def _fmt_rate(value):
    rounded = round(value * 10) / 10
    return str(int(rounded)) if abs(rounded - round(rounded)) < 1e-9 else f"{rounded:.1f}"


def _fmt_step(value):
    if value >= 0.1:
        return f"{value:.3f}"
    if value >= 0.01:
        return f"{value:.4f}"
    return f"{value:.3g}"


# ---------------------------------------------------------------------------
# 信号与量化
# ---------------------------------------------------------------------------

def analog_value(t, p):
    angle = math.tau * p["f0"] * t
    if p["wave"] == "sine":
        return p["A"] * math.sin(angle)
    return p["A"] * COMPOSITE_NORMALISER * _composite_raw(angle)


def components_of(p):
    if p["wave"] == "sine":
        return [{"f": p["f0"], "a": 1.0}]
    return [{"f": p["f0"] * tone["k"], "a": tone["amp"]} for tone in COMPOSITE_TONES]


def quantize_value(x, p, levels, delta):
    """量化器：均匀量化使用中点型电平；μ律压扩在压缩域量化。"""
    clipped = clamp(x, -p["A"], p["A"])

    if p["law"] == "uniform":
        index = clamp(math.floor((clipped + p["A"]) / delta), 0, levels - 1)
        return index, -p["A"] + (index + 0.5) * delta

    # 简化 μ 律：把输入压缩到 [-1, 1]，在压缩域均匀量化，再扩张回原幅度。
    u = clipped / p["A"]
    compressed = math.copysign(math.log1p(MU * abs(u)) / math.log1p(MU), u)
    index = clamp(math.floor(((compressed + 1.0) / 2.0) * levels), 0, levels - 1)
    compressed_q = -1.0 + (index + 0.5) * (2.0 / levels)
    expanded = math.copysign((math.pow(1.0 + MU, abs(compressed_q)) - 1.0) / MU, compressed_q)
    return index, p["A"] * expanded


def sinc(value):
    if abs(value) < 1e-9:
        return 1.0
    angle = math.pi * value
    return math.sin(angle) / angle


# ---------------------------------------------------------------------------
# 频谱：基带谱线与以 fs 为周期的镜像
# ---------------------------------------------------------------------------

def build_spectrum(p, fs, fmax):
    components = components_of(p)
    xmax = fs + fmax
    max_weight = max(component["a"] for component in components)
    grouped = {}

    def add(frequency, amplitude, kind):
        if frequency < -1e-9 or frequency > xmax + 1e-9:
            return
        key = round(max(0.0, frequency), 6)
        entry = grouped.setdefault(key, {"f": max(0.0, frequency), "base": 0.0, "image": 0.0, "alias": 0.0})
        entry[kind] = max(entry[kind], amplitude)

    for component in components:
        add(component["f"], component["a"] / max_weight, "base")

    max_order = min(80, math.ceil((xmax + fmax) / fs) + 1)
    for order in range(1, max_order + 1):
        for component in components:
            amplitude = component["a"] / max_weight
            lower = abs(order * fs - component["f"])
            if lower <= xmax + 1e-9:
                add(lower, amplitude, "alias" if lower < fs / 2 - 1e-9 else "image")
            upper = order * fs + component["f"]
            if upper <= xmax + 1e-9:
                add(upper, amplitude, "image")

    entries = [grouped[key] for key in sorted(grouped)]
    return {"xmax": xmax, "entries": entries}


# ---------------------------------------------------------------------------
# 仿真主流程
# ---------------------------------------------------------------------------

@lru_cache(maxsize=128)
def _simulate_cached(wave, f0, A, fs, bits, law):
    p = sanitize_params({"wave": wave, "f0": f0, "A": A, "fs": fs, "bits": bits, "law": law})

    T = TARGET_PERIODS / p["f0"]
    Ts = 1.0 / p["fs"]
    fmax = p["f0"] * (1 if p["wave"] == "sine" else 3)
    levels = 2 ** p["bits"]
    delta = 2.0 * p["A"] / levels
    ratio = p["fs"] / fmax

    # 采样定理：fs > 2 fmax 才能保证无混叠；恰好相等标为“临界”。
    if abs(p["fs"] - 2 * fmax) <= 1e-9:
        status = "critical"
    elif p["fs"] > 2 * fmax + 1e-9:
        status = "ok"
    else:
        status = "alias"

    # 采样、量化、编码
    sample_count = int(p["fs"] * T + 1e-9) + 1
    samples = []
    for k in range(sample_count):
        t = k * Ts
        x = analog_value(t, p)
        index, q = quantize_value(x, p, levels, delta)
        code = format(index, "0{}b".format(p["bits"]))
        samples.append({
            "k": k,
            "t": t,
            "x": x,
            "q": q,
            "idx": index,
            "code": code,
        })

    # 量化信噪比：观察窗口内的高密度网格测量，避免采样率影响指标。
    signal_power = 0.0
    noise_power = 0.0
    for i in range(SQNR_GRID + 1):
        x = analog_value(T * i / SQNR_GRID, p)
        _, q = quantize_value(x, p, levels, delta)
        signal_power += x * x
        noise_power += (x - q) ** 2
    sqnr = 10.0 * math.log10(max(signal_power, 1e-18) / max(noise_power, 1e-18))

    # 理想低通重建：sinc 插值，窗口外多取一些样本以减小截断误差。
    guard = int(clamp(math.ceil((p["fs"] * T) / 3.0), RECON_MIN_GUARD, RECON_MAX_GUARD))
    reconstruction_samples = []
    for k in range(-guard, sample_count + guard):
        t = k * Ts
        x = analog_value(t, p)
        _, q = quantize_value(x, p, levels, delta)
        reconstruction_samples.append((t, q))
    guard_count = len(reconstruction_samples)

    recon = []
    max_abs_error = 0.0
    squared_error = 0.0
    for i in range(RECON_GRID + 1):
        t = T * i / RECON_GRID
        value = 0.0
        for j in range(guard_count):
            sample_t, sample_q = reconstruction_samples[j]
            value += sample_q * sinc((t - sample_t) / Ts)
        recon.append(value)
        error = abs(value - analog_value(t, p))
        squared_error += error * error
        if error > max_abs_error:
            max_abs_error = error
    rmse = math.sqrt(squared_error / (RECON_GRID + 1))

    alias_freq = None
    if status == "alias" and p["wave"] == "sine":
        # 取离 f0 最近的 fs 倍数，得到折叠后的频率（0.5 向上取整）。
        order = max(1, int(math.floor(p["f0"] / p["fs"] + 0.5)))
        alias_freq = abs(p["f0"] - order * p["fs"])

    analog_curve_t = [T * i / ANALOG_GRID for i in range(ANALOG_GRID + 1)]
    analog_curve_x = [analog_value(t, p) for t in analog_curve_t]
    spectrum = build_spectrum(p, p["fs"], fmax)

    # 输出前做适当的数值舍入，减小 JSON 体积；显示用指标保持足够精度。
    model = {
        "T": T,
        "Ts": Ts,
        "fmax": fmax,
        "L": levels,
        "delta": delta,
        "ratio": ratio,
        "status": status,
        "N": sample_count,
        "sqnr": sqnr,
        "rmse": rmse,
        "max_error": max_abs_error,
        "alias_freq": alias_freq,
        "samples": [
            {
                "k": s["k"],
                "t": round(s["t"], 6),
                "x": round(s["x"], 6),
                "q": round(s["q"], 6),
                "idx": s["idx"],
                "code": s["code"],
            }
            for s in samples
        ],
        "recon": [round(value, 6) for value in recon],
        "recon_grid": RECON_GRID,
        "spectrum": {
            "xmax": spectrum["xmax"],
            "entries": [
                {
                    "f": round(entry["f"], 6),
                    "base": round(entry["base"], 5),
                    "image": round(entry["image"], 5),
                    "alias": round(entry["alias"], 5),
                }
                for entry in spectrum["entries"]
            ],
        },
        "analog_curve": {
            "t": [round(t, 6) for t in analog_curve_t],
            "x": [round(x, 6) for x in analog_curve_x],
        },
    }

    payload = {
        "config": CONFIG,
        "params": p,
        "active_preset": find_matching_preset(p),
        "model": model,
        "ui": build_ui(p, model),
        "code_html": build_code_html(p, model),
    }
    return payload


def get_payload(raw_params):
    """清洗参数、命中缓存并返回完整载荷。"""
    p = sanitize_params(raw_params)
    return _simulate_cached(p["wave"], p["f0"], p["A"], p["fs"], p["bits"], p["law"])


# ---------------------------------------------------------------------------
# 界面文案与状态（全部由 Python 统一生成）
# ---------------------------------------------------------------------------

def build_ui(p, model):
    levels = model["L"]
    status = model["status"]
    ratio = model["ratio"]
    fs = p["fs"]
    f0 = p["f0"]
    T = model["T"]
    rmse = model["rmse"]
    sqnr = model["sqnr"]
    alias_freq = model["alias_freq"]
    bitrate = fs * p["bits"]

    fit_state = "ok" if status == "ok" else ("warn" if status == "critical" else "bad")
    fit_text = "满足采样定理" if status == "ok" else ("临界采样，建议留保护带" if status == "critical" else "发生频谱混叠")
    fit_icon = "check" if status == "ok" else "alert"

    if status == "alias":
        if p["wave"] == "sine" and alias_freq is not None:
            target = "0 Hz（直流）" if abs(alias_freq) < 5e-3 else "{} Hz".format(_fmt_hz(alias_freq))
            hint = "fs 低于 2fmax，镜像落进通带：f0 被折叠到 {}。提高 fs 或降低 f0 试试。".format(target)
        else:
            hint = "fs 低于 2fmax，频谱镜像落进通带，重建波形已经失真。提高 fs 或降低 f0 试试。"
    elif status == "critical":
        hint = "fs 恰好等于 2fmax：这是临界采样，相位不当时会丢失信息，工程上要留出保护带。"
    elif p["law"] == "mu-law":
        hint = "μ律压扩让小信号获得更细的量化间隔，大信号的误差会相对变大；对比 SQNR 的变化。"
    elif p["bits"] <= 2:
        hint = "2 bit 只有 4 个量化级，阶梯变粗、量化噪声明显。试试提高 n，观察 SQNR。"
    else:
        hint = "当前采样充足。把 fs 降到 2fmax 以下，观察频谱镜像如何折叠进通带并让重建失真。"

    sample_status = {
        "ok": "满足采样定理",
        "critical": "临界采样：fs = 2fmax",
        "alias": "采样率不足，发生混叠",
    }[status]
    sample_count = "{} 个采样点".format(model["N"])
    wave_name = "正弦波" if p["wave"] == "sine" else "复合波（基波与 2、3 次谐波）"

    if status == "alias":
        if p["wave"] == "sine" and alias_freq is not None:
            target = "0 Hz（直流）" if abs(alias_freq) < 5e-3 else "{} Hz".format(_fmt_hz(alias_freq))
            spectrum_status = "发生混叠 · 折叠到 {}".format(target)
        else:
            spectrum_status = "镜像落入通带，发生混叠"
    elif status == "critical":
        spectrum_status = "临界采样 · 镜像落在 fs / 2"
    else:
        spectrum_status = "频谱无混叠"

    state_word = {"ok": "满足采样定理", "critical": "处于临界采样", "alias": "发生混叠"}[status]
    no_alias_word = {"ok": "没有混叠", "critical": "临界采样", "alias": "发生混叠"}[status]

    if p["law"] == "mu-law":
        runtime_note = "μ律压扩 · μ = 255 · 小信号量化间隔更细，大信号误差相对变大。"
    else:
        theoretical = 6.02 * p["bits"] + 1.76
        runtime_note = "均匀量化 · Δ = {} · 满量程正弦理论 SQNR ≈ {:.2f} dB。".format(_fmt_step(model["delta"]), theoretical)

    ui = {
        "sidebar": {
            "signal_note": "单频正弦" if p["wave"] == "sine" else "基波 + 2、3 次谐波",
            "sampling_note_html": "f<sub>max</sub> = {:.2f} Hz".format(model["fmax"]),
            "quant_note": "μ律压扩 · μ = 255" if p["law"] == "mu-law" else "均匀量化",
            "hint": hint,
            "fit_state": fit_state,
            "fit_text": fit_text,
            "fit_icon": fit_icon,
            "metric_ratio": "{}×".format(_fmt_ratio(ratio)),
            "ratio_state": "" if status == "ok" else ("caution" if status == "critical" else "warn"),
            "metric_levels": "{} 级".format(levels),
            "metric_sqnr": "{:.1f} dB".format(sqnr),
            "metric_rmse": _fmt_rmse(rmse),
            "metric_bitrate": "{} bit/s".format(_fmt_rate(bitrate)),
            "fab_summary": "fs {:.1f} Hz · {} bit".format(fs, p["bits"]),
        },
        "pipeline": {
            "signal": "{} · {:.2f} Hz".format("正弦" if p["wave"] == "sine" else "复合", f0),
            "sampling": "{:.1f} Hz".format(fs),
            "quant": "{} bit · {} 级".format(p["bits"], levels),
            "encode": "{} bit/s".format(_fmt_rate(bitrate)),
            "recon": "RMSE {}".format(_fmt_rmse(rmse)),
        },
        "cards": {
            "sample_status": sample_status,
            "sample_state": fit_state,
            "sample_count": sample_count,
            "pcm_label": "PCM 码流 · 前 {} 点".format(min(6, model["N"])),
            "recon_rmse": _fmt_rmse(rmse),
            "recon_note": "理想低通截止 fs / 2 = {} Hz".format(_fmt_hz(fs / 2)),
            "spectrum_status": spectrum_status,
            "spectrum_state": fit_state,
            "nyquist_chip": "fs / 2 = {} Hz".format(_fmt_hz(fs / 2)),
            "aria_sample": "模拟输入与采样：{}，基波 {:.2f} 赫兹，采样 {} 个点，{}".format(wave_name, f0, model["N"], state_word),
            "aria_quant": "量化与编码：{} 位量化，共 {} 个量化级，{}，波形显示原始信号与量化保持".format(p["bits"], levels, "均匀量化" if p["law"] == "uniform" else "μ律压扩"),
            "aria_recon": "PCM 重建：理想低通重建波形与原始波形对比，均方根误差 {}".format(_fmt_rmse(rmse)),
            "aria_spectrum": "频谱与混叠：基带最高频率 {:.2f} 赫兹，采样频率 {:.1f} 赫兹，{}".format(model["fmax"], fs, no_alias_word),
        },
        "runtime": {
            "status": {"ok": "正常", "critical": "临界", "alias": "混叠"}[status],
            "status_state": fit_state,
            "sqnr_html": "{:.1f} <small>dB</small>".format(sqnr),
            "bitrate_html": "{} <small>bit/s</small>".format(_fmt_rate(bitrate)),
            "rmse": _fmt_rmse(rmse),
            "code_note": "前 {} 个采样点 · {} bit".format(min(6, model["N"]), p["bits"]),
            "note": runtime_note,
        },
    }
    return ui


# ---------------------------------------------------------------------------
# 代码视图：生成 Python 高亮 HTML，参数位置可交互
# ---------------------------------------------------------------------------

_CODE_TOKEN_RE = re.compile(
    r"(@@[A-Za-z0-9_]+@@)"
    r"|(#[^\n]*)"
    r"|([fF]?(?:\"(?:[^\"\\]|\\.)*\"|'(?:[^'\\]|\\.)*'))"
    r"|(\b(?:for|in|if|else|True|False|None|def|return|import|from|range|len|int|format)\b)"
    r"|(\b\d+(?:\.\d+)?\b)"
    r"|(\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\())"
)


def _attr(value):
    return html.escape(str(value), quote=True)


def _edit_token(param, display, label, inputmode):
    return (
        '<span class="tok-edit" contenteditable="true" role="textbox" spellcheck="false" '
        'aria-label="{}" title="点击修改；Enter 确认，Esc 取消" data-param="{}" inputmode="{}">{}</span>'
    ).format(_attr("{}，当前值 {}".format(label, display)), _attr(param), _attr(inputmode), html.escape(display))


def _pick_token(cycle, value, label, title):
    return (
        '<span class="tok-pick tok-s" role="button" tabindex="0" data-cycle="{}" '
        'aria-label="{}" title="{}">"{}"</span>'
    ).format(_attr(cycle), _attr(label + "，点击切换"), _attr(title), html.escape(value))


def _highlight_python_line(line, edits):
    result = []
    last = 0
    for match in _CODE_TOKEN_RE.finditer(line):
        result.append(html.escape(line[last:match.start()]))
        token = match.group(0)
        if match.group(1):
            key = token[2:-2]
            result.append(edits.get(key, html.escape(token)))
        elif match.group(2):
            # 行尾注释单独标记：手机上会自动换到下一行并缩进，避免左右滑动。
            trailing = line[:match.start()].strip() != ""
            css_class = "tok-c tok-trail" if trailing else "tok-c"
            result.append('<span class="{}">{}</span>'.format(css_class, html.escape(token)))
        elif match.group(3):
            result.append('<span class="tok-s">{}</span>'.format(html.escape(token)))
        elif match.group(4):
            result.append('<span class="tok-k">{}</span>'.format(html.escape(token)))
        elif match.group(5):
            result.append('<span class="tok-n">{}</span>'.format(html.escape(token)))
        elif match.group(6):
            result.append('<span class="tok-f">{}</span>'.format(html.escape(token)))
        else:
            result.append(html.escape(token))
        last = match.end()
    result.append(html.escape(line[last:]))
    return "".join(result)


def build_code_html(p, model):
    edit_tokens = {
        "wave": _pick_token("wave", p["wave"], "信号类型：{}".format("正弦波" if p["wave"] == "sine" else "复合波"), "点击切换信号类型"),
        "law": _pick_token("law", p["law"], "量化方式：{}".format("均匀量化" if p["law"] == "uniform" else "μ律压扩"), "点击切换量化方式"),
        "f0": _edit_token("f0", "{:.2f}".format(p["f0"]), "基波频率 F0", RANGES["f0"]["inputmode"]),
        "A": _edit_token("A", "{:.2f}".format(p["A"]), "信号幅度 AMP", RANGES["A"]["inputmode"]),
        "fs": _edit_token("fs", "{:.1f}".format(p["fs"]), "采样频率 FS", RANGES["fs"]["inputmode"]),
        "bits": _edit_token("bits", "{}".format(p["bits"]), "量化位数 BITS", "numeric"),
    }

    lines = [
        "# ===== 模拟信号数字化 · PCM 仿真 =====",
        "# 点击高亮参数即可修改，侧边栏与波形实时同步",
        "# —— 参数区 ——",
        "WAVE = @@wave@@       # 信号类型: sine | composite",
        "F0   = @@f0@@         # 基波频率 (Hz)",
        "AMP  = @@A@@          # 信号幅度",
        "FS   = @@fs@@         # 采样频率 (Hz)",
        "BITS = @@bits@@       # 量化位数",
        "LAW  = @@law@@        # 量化方式: uniform | mu-law",
        "MU   = 255            # μ律压扩系数",
        "# —— 派生参数 ——",
        "T     = 3 / F0        # 观察窗口 (s)",
        "TS    = 1 / FS        # 采样间隔",
        'FMAX  = F0 if WAVE == "sine" else 3 * F0',
        "L     = 2 ** BITS     # 量化级数",
        "DELTA = 2 * AMP / L   # 量化间隔",
        "# —— 采样、量化与编码 ——",
        "samples = []",
        "for k in range(int(FS * T) + 1):",
        "    t = k * TS",
        "    x = analog(t)                # 模拟信号 x(t)",
        "    idx, q = quantize(x)         # 量化 → 级编号 / 量化值",
        '    code = format(idx, f"0{BITS}b")',
        "    samples.append((t, x, q, code))",
        "# —— 理想低通重建与误差 ——",
        "rmse = 0.0",
        "for t in grid:",
        "    r = sinc_reconstruct(t, samples)   # 理想低通重建",
        "    rmse += (r - analog(t)) ** 2",
        "rmse = (rmse / len(grid)) ** 0.5",
    ]

    output = []
    for index, line in enumerate(lines, start=1):
        rendered = _highlight_python_line(line, edit_tokens) if line else " "
        output.append(
            '<div class="code-line"><span class="ln" aria-hidden="true">{}</span>'
            '<span class="code-text">{}</span></div>'.format(index, rendered)
        )
    return "".join(output)
