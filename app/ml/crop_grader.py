"""Per-crop photo grader (tomato, potato, brinjal).
A photo is graded by an A-vs-C classifier on hand-crafted colour/defect/texture features:
  p(A) high -> A, p(A) low -> C, in between -> B (intermediate: neither clearly A nor clearly C).
A crop gate rejects photos that look like another crop. sklearn + numpy only (fits Render free tier)."""
import io
import numpy as np
from PIL import Image, ImageEnhance
from scipy import ndimage as ndi

SIZE = 160
CROPS = ("tomato", "potato", "brinjal")
LABELS = CROPS + ("other",)
VIEWS = {"c90": (0.90, 0, 0), "c70": (0.70, 0, 0), "c50": (0.50, 0, 0)}   # centred crops used at inference (TTA)


def _img(src):
    if isinstance(src, Image.Image):
        im = src.convert("RGB")
    else:
        im = Image.open(io.BytesIO(src) if isinstance(src, (bytes, bytearray)) else src).convert("RGB")
    im.thumbnail((SIZE, SIZE))
    return im


def _maps(im):
    hsv = np.array(im.convert("HSV"), float) / 255.0
    rgb = np.array(im, float) / 255.0
    g = np.array(im.convert("L"), float) / 255.0
    mag = np.hypot(ndi.sobel(g, 1), ndi.sobel(g, 0))
    lap = np.abs(ndi.laplace(g))
    H, W = g.shape
    p = g[: H // 8 * 8, : W // 8 * 8].reshape(H // 8, 8, W // 8, 8).std(axis=(1, 3))
    patch = np.kron(p, np.ones((8, 8)))
    patch = np.pad(patch, ((0, H - patch.shape[0]), (0, W - patch.shape[1])), mode="edge")
    return dict(h=hsv[..., 0], s=hsv[..., 1], v=hsv[..., 2], r=rgb[..., 0], g=rgb[..., 1], b=rgb[..., 2],
                mag=mag, lap=lap, patch=patch, H=H, W=W)


def _region(m, scale, dx=0.0, dy=0.0, ring=False):
    H, W = m["H"], m["W"]
    R = np.zeros((H, W), bool)
    ch, cw = int(H * scale), int(W * scale)
    y0 = int(np.clip((H - ch) / 2 + dy * H, 0, H - ch)); x0 = int(np.clip((W - cw) / 2 + dx * W, 0, W - cw))
    R[y0:y0 + ch, x0:x0 + cw] = True
    return ~R if ring else R


FOLIAGE_CROPS = {"tomato", "brinjal"}   # leaves in the background must not decide the grade


def feats(m, R, nofoliage=False):
    h, s, v = m["h"], m["s"], m["v"]
    fg = ((s > 0.2) | (v < 0.4)) & R
    if nofoliage:
        fg &= ~((h > 0.18) & (h < 0.45) & (s > 0.25) & (v > 0.15))
    M = fg if fg.sum() >= 80 else R
    n = max(1, M.sum())
    f = []
    Hh, _, _ = np.histogram2d(h[M], s[M], bins=[12, 3], range=[[0, 1], [0, 1]]); f += list(Hh.flatten() / n)
    f += list(np.histogram(v[M], bins=6, range=(0, 1))[0] / n) + list(np.histogram(s[M], bins=6, range=(0, 1))[0] / n)
    for k in ("r", "g", "b", "s", "v"):
        f += [m[k][M].mean(), m[k][M].std()]
    a = h[M] * 2 * np.pi
    f += [np.sin(a).mean(), np.cos(a).mean(), 1 - np.hypot(np.sin(a).mean(), np.cos(a).mean())]
    red = ((h < 0.04) | (h > 0.95)) & (s > 0.4)
    f += [(red & M).sum() / n,
          ((h >= 0.04) & (h < 0.17) & (s > 0.3) & M).sum() / n,                       # orange/yellow
          ((h >= 0.17) & (h < 0.45) & (s > 0.2) & M).sum() / n,                       # green
          ((h >= 0.7) & (h <= 0.95) & (s > 0.2) & M).sum() / n,                       # purple/pink
          ((h >= 0.04) & (h < 0.14) & (s > 0.3) & (v < 0.5) & (v > 0.12) & M).sum() / n,  # brown
          ((v < 0.22) & M).sum() / n,                                                 # dark spots
          ((s < 0.2) & (v > 0.75) & M).sum() / n]                                     # whitish / mould / glare
    f += [m["mag"][R].mean(), m["mag"][R].std(), m["lap"][R].mean(), m["patch"][R].mean(), M.sum() / max(1, R.sum())]
    return np.array(f, float)


def _jitter(im, rng):
    """Phone-camera variation: brightness, contrast, colour saturation and white balance."""
    im = ImageEnhance.Brightness(im).enhance(rng.uniform(0.65, 1.35))
    im = ImageEnhance.Contrast(im).enhance(rng.uniform(0.75, 1.30))
    im = ImageEnhance.Color(im).enhance(rng.uniform(0.7, 1.3))
    a = np.array(im, float) * rng.uniform(0.9, 1.1, 3)
    return Image.fromarray(np.clip(a, 0, 255).astype("uint8"))


def views_for(im, train=False, rng=None, nofoliage=False):
    """Feature vectors for several centred crops (and, for training, random crops)."""
    m = _maps(im)
    specs = [(0.9, 0, 0), (0.7, 0, 0), (0.5, 0, 0)]
    extra = []
    if train:
        rng = rng or np.random.default_rng(0)
        for _ in range(3):
            mj = _maps(_jitter(im, rng))
            extra.append(feats(mj, _region(mj, 0.7), nofoliage))
        rng = rng or np.random.default_rng(0)
        for _ in range(3):
            specs.append((float(rng.uniform(0.55, 0.95)), float(rng.uniform(-.08, .08)), float(rng.uniform(-.08, .08))))
    return np.vstack([feats(m, _region(m, *sp), nofoliage) for sp in specs] + extra)


def border_features(im):
    m = _maps(im)
    return feats(m, _region(m, 0.6, ring=True))


# ----------------------------------------------------------------------------------------------
# Training + inference
# ----------------------------------------------------------------------------------------------
import glob
import json
import os
import joblib
import sklearn
from PIL import ImageDraw
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedKFold
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

MODEL_FILE = "crop_grader.joblib"
METRICS_FILE = "crop_grader_metrics.json"
T_OTHER, T_MISMATCH, T_SEL_LOW = 0.60, 0.60, 0.30   # gate decision thresholds


def _onehot(crop, n):
    return np.tile([float(crop == c) for c in CROPS], (n, 1))


def _synthetic_negatives(n=90, seed=7):
    """Plain / blocky / gradient pictures with random coloured shapes: colour alone must not mean 'vegetable'."""
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(n):
        W = H = 200
        k = int(rng.integers(0, 3))
        if k == 0:
            bg = np.full((H, W, 3), rng.integers(0, 256, 3), float)
        elif k == 1:
            a, b = rng.integers(0, 256, 3), rng.integers(0, 256, 3)
            t = np.linspace(0, 1, W)[None, :, None]
            bg = (a * (1 - t) + b * t) * np.ones((H, 1, 1))
        else:
            bg = np.kron(rng.integers(0, 256, (H // 8, W // 8, 3)), np.ones((8, 8, 1)))
        im = Image.fromarray(np.clip(bg, 0, 255).astype("uint8"))
        d = ImageDraw.Draw(im)
        for _ in range(int(rng.integers(0, 5))):
            col = tuple(int(x) for x in rng.integers(0, 256, 3))
            x0, y0 = (int(v) for v in rng.integers(0, 120, 2))
            w, h = (int(v) for v in rng.integers(30, 110, 2))
            (d.ellipse if rng.random() < 0.6 else d.rectangle)([x0, y0, x0 + w, y0 + h], fill=col)
        out.append(im)
    return out


def _collect(data_dir):
    rows, k = [], 0
    def add(crop, grade, im, real=True, lab=False):
        nonlocal k
        rows.append(dict(crop=crop, grade=grade, id=k, real=real, lab=lab, V=views_for(im, not lab, np.random.default_rng(k)), B=border_features(im)))
        k += 1

    def lab_img(f):      # Fruits-360 style studio pictures are 100px: upscale so texture statistics match the others
        return Image.open(f).convert("RGB").resize((SIZE, SIZE), Image.LANCZOS)
    for crop in CROPS:
        for g in ("A", "C", "_review"):
            for f in sorted(glob.glob(f"{data_dir}/{crop}/{g}/*.jpg")):
                add(crop, g, _img(f))
    for crop in CROPS:                                      # studio pictures of the 3 crops: help the crop gate only
        for f in sorted(glob.glob(f"{data_dir}/{crop}/gate_lab/*.jpg")):
            add(crop, "gate", lab_img(f), lab=True)
    for f in sorted(glob.glob(f"{data_dir}/other/*.jpg")):
        add("other", "other", _img(f))
    for f in sorted(glob.glob(f"{data_dir}/other_lab/*.jpg")):   # onion, banana, apple, cucumber, mixed fruit ...
        add("other", "other", lab_img(f), lab=True)
    for im in _synthetic_negatives():
        add("other", "other", im, real=False)
    return rows


def _rf():
    return RandomForestClassifier(500, min_samples_leaf=2, class_weight="balanced_subsample", random_state=0, n_jobs=-1)


def _fit_grader(rows):
    X = np.vstack([np.hstack([r["V"], _onehot(r["crop"], len(r["V"]))]) for r in rows])
    y = np.concatenate([[1 if r["grade"] == "A" else 0] * len(r["V"]) for r in rows])
    return _rf().fit(X, y)


def _score(model, r):
    return float(model.predict_proba(np.hstack([r["V"][:3], _onehot(r["crop"], 3)]))[:, 1].mean())


def _bands(oof, y):
    hi = float(np.clip(np.percentile(oof[y == 0], 95), 0.60, 0.90))   # <=5% of C photos reach A
    lo = float(np.clip(np.percentile(oof[y == 1], 5), 0.10, 0.40))    # <=5% of A photos fall to C
    return lo, hi


def _grade(p, lo, hi):
    return "A" if p >= hi else ("C" if p <= lo else "B")


def _gate_make():
    return RandomForestClassifier(400, min_samples_leaf=2, class_weight="balanced_subsample", random_state=0, n_jobs=-1)


def _weight(r):
    """Studio (Fruits-360) pictures are plentiful but unlike phone photos: down-weight them so real photos decide."""
    if r["crop"] in CROPS and not r["lab"]:
        return 1.0
    if r["lab"]:
        return 0.15 if r["crop"] == "other" else 0.5
    return 3.0 if r["real"] else 0.3          # real non-target photos count more, synthetic shapes less


def _gate_fit(rows):
    X = np.vstack([r["V"] for r in rows])
    y = np.concatenate([[LABELS.index(r["crop"])] * len(r["V"]) for r in rows])
    w = np.concatenate([[_weight(r)] * len(r["V"]) for r in rows])
    return _gate_make().fit(X, y, sample_weight=w)


def decide(p, sel):
    """p = [tomato, potato, brinjal, other] probabilities. -> (status, detected_crop)"""
    si = CROPS.index(sel)
    if p[3] >= T_OTHER:
        return "unknown_object", None
    pm, im = max((p[i], i) for i in range(3) if i != si)
    if pm >= T_MISMATCH and p[si] < T_SEL_LOW:
        return "crop_mismatch", CROPS[im]
    return "ok", None


T_CROP_MIN = 0.50   # best crop must reach this probability, otherwise the photo is "not recognised"


def decide_auto(p):
    """p = [tomato, potato, brinjal, other] -> detected crop name, or None when nothing recognisable is in the photo."""
    if p[3] >= T_OTHER:
        return None
    i = int(np.argmax(p[:3]))
    return CROPS[i] if p[i] >= T_CROP_MIN else None


def train(data_dir="data/images", models_dir="models", reps=3):
    rows = _collect(data_dir)
    ac = [r for r in rows if r["grade"] in ("A", "C")]
    y = np.array([1 if r["grade"] == "A" else 0 for r in ac])
    oof = np.zeros(len(ac))
    for rep in range(reps):                                   # out-of-fold scores (photos the model has not seen)
        for tr, te in StratifiedKFold(5, shuffle=True, random_state=rep).split(np.zeros(len(y)), y):
            m = _fit_grader([ac[i] for i in tr])
            for i in te:
                oof[i] += _score(m, ac[i]) / reps
    lo, hi = _bands(oof, y)
    metrics = {"data_source": "web_photos_small",
               "trained_on": {**{c: {g: sum(1 for r in rows if r["crop"] == c and r["grade"] == g) for g in ("A", "C", "_review")} for c in CROPS},
                              "other_real": sum(1 for r in rows if r["crop"] == "other" and r["real"] and not r["lab"]),
                              "other_studio": sum(1 for r in rows if r["crop"] == "other" and r["lab"]),
                              "gate_only_studio_crop_photos": sum(1 for r in rows if r["grade"] == "gate"),
                              "other_synthetic": sum(1 for r in rows if r["crop"] == "other" and not r["real"])},
               "thresholds": {"C_if_pA_le": round(lo, 3), "A_if_pA_ge": round(hi, 3)}, "per_crop": {}}
    for c in CROPS:
        ix = [i for i, r in enumerate(ac) if r["crop"] == c]
        conf = {"A": {"A": 0, "B": 0, "C": 0}, "C": {"A": 0, "B": 0, "C": 0}}
        for i in ix:
            conf[ac[i]["grade"]][_grade(oof[i], lo, hi)] += 1
        Xb = np.vstack([ac[i]["B"] for i in ix]); yb = y[ix]; pb = np.zeros(len(ix))      # background-shortcut check
        for tr, te in StratifiedKFold(5, shuffle=True, random_state=0).split(Xb, yb):
            pb[te] = make_pipeline(StandardScaler(), LogisticRegression(C=0.3, class_weight="balanced", max_iter=3000)).fit(Xb[tr], yb[tr]).predict_proba(Xb[te])[:, 1]
        metrics["per_crop"][c] = {"auc_A_vs_C": round(float(roc_auc_score(y[ix], oof[ix])), 3),
                                  "auc_border_only_shortcut_check": round(float(roc_auc_score(yb, pb)), 3), "confusion_true_vs_predicted": conf}
    # ---- gate: which of the 3 crops (or 'other') is in the photo? out-of-fold probabilities
    lab = np.array([LABELS.index(r["crop"]) for r in rows])
    P = np.zeros((len(rows), 4))
    for tr, te in StratifiedKFold(5, shuffle=True, random_state=0).split(np.zeros(len(rows)), lab):
        g = _gate_fit([rows[i] for i in tr])
        for i in te:
            P[i] = g.predict_proba(rows[i]["V"][:3]).mean(0)
    gm = {}
    for c in CROPS:
        own = [i for i, r in enumerate(rows) if r["crop"] == c and not r["lab"]]
        ok = np.mean([decide(P[i], c)[0] == "ok" for i in own])
        wrong_rej = np.mean([decide(P[i], c)[0] != "ok" for i, r in enumerate(rows) if r["crop"] in CROPS and r["crop"] != c and not r["lab"]])
        oth_real = np.mean([decide(P[i], c)[0] != "ok" for i, r in enumerate(rows) if r["crop"] == "other" and r["real"] and not r["lab"]])
        oth_lab = np.mean([decide(P[i], c)[0] != "ok" for i, r in enumerate(rows) if r["crop"] == "other" and r["lab"]])
        oth_syn = np.mean([decide(P[i], c)[0] != "ok" for i, r in enumerate(rows) if r["crop"] == "other" and not r["real"]])
        gm[c] = {"correct_photos_accepted": round(float(ok), 3), "other_crop_photos_rejected": round(float(wrong_rej), 3),
                 "other_real_photos_rejected": round(float(oth_real), 3), "other_studio_photos_rejected": round(float(oth_lab), 3), "synthetic_negatives_rejected": round(float(oth_syn), 3)}
    metrics["gate_cv"] = gm
    am = {}
    for c in CROPS:
        own = [i for i, r in enumerate(rows) if r["crop"] == c and not r["lab"]]
        det = [decide_auto(P[i]) for i in own]
        am[c] = {"detected_correctly": round(float(np.mean([d == c for d in det])), 3),
                 "detected_as_other_crop": round(float(np.mean([d is not None and d != c for d in det])), 3),
                 "not_recognised": round(float(np.mean([d is None for d in det])), 3)}
    for name, sel in (("other_real_photos", lambda r: r["real"] and not r["lab"]), ("other_studio_photos_onion_banana_apple_etc", lambda r: r["lab"]), ("synthetic_negatives", lambda r: not r["real"])):
        ix = [i for i, r in enumerate(rows) if r["crop"] == "other" and sel(r)]
        am[name] = {"correctly_not_recognised": round(float(np.mean([decide_auto(P[i]) is None for i in ix])), 3)}
    metrics["auto_detect_cv"] = am
    gate = _gate_fit(rows)
    model = _fit_grader(ac)
    rev = [r for r in rows if r["grade"] == "_review"]
    if rev:
        cnt = {"A": 0, "B": 0, "C": 0}
        for r in rev:
            cnt[_grade(_score(model, r), lo, hi)] += 1
        metrics["tomato_non_red_review_set_predicted"] = cnt
    metrics["versions"] = {"scikit-learn": sklearn.__version__, "numpy": np.__version__}
    metrics["warnings"] = ["Small web-photo dataset; accuracy on real phone photos is unmeasured.",
                           "Photo background differs between A and C (shortcut risk): see auc_border_only_shortcut_check.",
                           "B = intermediate band (neither clearly A nor clearly C); no real B photos were available.",
                           "'Other' class has few real photos (no real onion/banana/cucumber etc.), so unknown objects can still be missed."]
    os.makedirs(models_dir, exist_ok=True)
    joblib.dump({"model": model, "gate": gate, "lo": lo, "hi": hi, "crops": CROPS}, os.path.join(models_dir, MODEL_FILE), compress=3)
    json.dump(metrics, open(os.path.join(models_dir, METRICS_FILE), "w"), indent=2)
    return metrics


class CropGrader:
    def __init__(self, models_dir="models"):
        path, mp = os.path.join(models_dir, MODEL_FILE), os.path.join(models_dir, METRICS_FILE)
        if not (os.path.exists(path) and os.path.exists(mp)):
            raise FileNotFoundError("crop grader not trained")
        self.metrics = json.load(open(mp))
        v = self.metrics.get("versions", {}).get("scikit-learn")
        if v and v != sklearn.__version__:
            raise RuntimeError(f"crop grader trained on scikit-learn {v}, running {sklearn.__version__}")
        d = joblib.load(path)
        self.model, self.gate, self.lo, self.hi = d["model"], d["gate"], d["lo"], d["hi"]

    def supports(self, crop):
        return crop in CROPS

    def _grade_for(self, V, crop, status="ok", detected=None):
        pA = float(self.model.predict_proba(np.hstack([V, _onehot(crop, 3)]))[:, 1].mean())
        g = _grade(pA, self.lo, self.hi)
        raw = {"A": pA, "B": max(0.0, 1 - abs(2 * pA - 1)), "C": 1 - pA}
        tot = sum(raw.values()) or 1.0
        probs = {k: round(v / tot, 3) for k, v in raw.items()}
        return {"grade": g, "confidence": probs[g], "probabilities": probs, "crop": crop, "status": status, "detected_crop": detected}

    @staticmethod
    def _blank(im):
        return float(np.array(im.convert("L"), float).std()) / 255 < 0.04        # plain/empty photo

    def grade_auto(self, img):
        """Crop is detected from the photo itself (tomato / potato / brinjal). Anything else -> unknown_object, no grade."""
        im = _img(img)
        V = views_for(im)[:3]
        p = self.gate.predict_proba(V).mean(0)
        crop = None if self._blank(im) else decide_auto(p)
        if crop is None:
            return {"grade": None, "confidence": None, "probabilities": None, "crop": None, "status": "unknown_object", "detected_crop": None}
        return self._grade_for(V, crop, "ok", crop)

    def grade(self, img, crop):
        """Crop selected by the caller: ok (graded) | crop_mismatch | unknown_object. Only 'ok' carries a grade."""
        im = _img(img)
        V = views_for(im)[:3]
        p = self.gate.predict_proba(V).mean(0)
        status, detected = ("unknown_object", None) if self._blank(im) else decide(p, crop)
        if status != "ok":
            return {"grade": None, "confidence": None, "probabilities": None, "crop": crop, "status": status, "detected_crop": detected}
        return self._grade_for(V, crop)
