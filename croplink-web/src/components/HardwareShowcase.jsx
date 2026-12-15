import { useMemo, useState } from 'react';
import { Cpu, Thermometer, Droplets, AlertTriangle, CheckCircle2, RotateCcw, Zap } from 'lucide-react';
import SampleBadge from './SampleBadge.jsx';

const PRESETS = [
  { code: 'VEG', label: 'Vegetables (VEG)', shelfRefH: 48, q10: 2.5, tempMax: 28, humMax: 90 },
  { code: 'FRUIT', label: 'Fruits (FRUIT)', shelfRefH: 96, q10: 2.3, tempMax: 26, humMax: 82 },
  { code: 'MILK', label: 'Milk / Liquid (MILK)', shelfRefH: 5, q10: 3.0, tempMax: 10, humMax: 80 },
  { code: 'GRAIN', label: 'Grains (GRAIN)', shelfRefH: 720, q10: 1.8, tempMax: 30, humMax: 65 },
];

function formatDuration(hours) {
  if (hours <= 0) return '0h (Critical)';
  if (hours >= 48) {
    const days = Math.floor(hours / 24);
    const rem = Math.round(hours % 24);
    return rem ? `${days}d ${rem}h` : `${days}d`;
  }
  return `${hours.toFixed(1)}h`;
}

export default function HardwareShowcase() {
  const [preset, setPreset] = useState(PRESETS[0]);
  const [tempC, setTempC] = useState(24);
  const [humPct, setHumPct] = useState(72);
  const [calibrated, setCalibrated] = useState(true);
  const [gasSpike, setGasSpike] = useState(false);

  const sim = useMemo(() => {
    let speed = Math.pow(preset.q10, (tempC - 20) / 10);
    if (humPct > preset.humMax) {
      speed *= 1 + Math.min(1, (humPct - preset.humMax) * 0.03);
    }
    if (gasSpike) speed *= 2.2;
    const remH = Math.max(0, Math.round((preset.shelfRefH / Math.max(0.25, speed)) * 10) / 10);
    const nh3 = gasSpike ? 28.4 : 4.2;
    const ratio = gasSpike ? 0.54 : 0.94;

    let level = 0;
    let statusText = 'SAFE: OPTIMAL STATE';
    if (gasSpike || tempC > preset.tempMax + 4 || remH <= 6) {
      level = 2;
      statusText = gasSpike ? 'CRIT: GAS SPIKE!' : 'CRIT: TOO HOT!';
    } else if (tempC > preset.tempMax || humPct > preset.humMax || remH <= 18) {
      level = 1;
      statusText = tempC > preset.tempMax ? 'WARN: TEMP HIGH' : 'WARN: HUMIDITY HIGH';
    }

    return {
      remH,
      remText: formatDuration(remH),
      nh3,
      ratio,
      level,
      statusText,
      speed: speed.toFixed(2),
    };
  }, [preset, tempC, humPct, gasSpike]);

  return (
    <section className="section" id="hardware">
      <div className="wrap">
        <div className="sec-head" data-rise="">
          <p className="eyebrow">IoT Cold-Chain Hardware</p>
          <h2>From breadboard sensor to live mobile freshness alerts.</h2>
          <p>
            Our custom ESP32 + MQ135 + DHT11 node monitors storage conditions in real time, syncs crop presets and
            calibration over WebSocket &amp; REST, and warns farmers in the CropLink mobile app before spoilage starts.
          </p>
        </div>

        {/* Real Hardware Photos */}
        <div
          data-rise=""
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: 20,
            marginBottom: 28,
          }}
        >
          <figure
            style={{
              margin: 0,
              borderRadius: 18,
              overflow: 'hidden',
              border: '1px solid rgba(255,255,255,0.12)',
              background: 'rgba(255,255,255,0.03)',
            }}
          >
            <img
              src="/images/hardware-breadboard.jpg"
              alt="CropLink ESP32 Cold-Chain Sensor Breadboard Prototype"
              style={{ width: '100%', height: 260, objectFit: 'cover', display: 'block' }}
              loading="lazy"
            />
            <figcaption style={{ padding: '12px 16px', fontSize: '0.88rem', color: 'rgba(255,255,255,0.78)' }}>
              <strong>Edge Node Prototype:</strong> ESP32 + MQ135 Gas + DHT11 + 128×64 OLED + 3 Tactile Buttons + Buzzer
            </figcaption>
          </figure>

          <figure
            style={{
              margin: 0,
              borderRadius: 18,
              overflow: 'hidden',
              border: '1px solid rgba(255,255,255,0.12)',
              background: 'rgba(255,255,255,0.03)',
            }}
          >
            <img
              src="/images/hardware-enclosure.jpg"
              alt="CropLink Cold-Chain Sensor Enclosure Unit"
              style={{ width: '100%', height: 260, objectFit: 'cover', display: 'block' }}
              loading="lazy"
            />
            <figcaption style={{ padding: '12px 16px', fontSize: '0.88rem', color: 'rgba(255,255,255,0.78)' }}>
              <strong>Field-Ready Enclosure:</strong> 3-button crop menu &amp; calibration synced with the CropLink Mobile App
            </figcaption>
          </figure>
        </div>

        {/* Interactive Hardware + App Simulation */}
        <div
          data-rise=""
          style={{
            borderRadius: 22,
            padding: 24,
            border: '1px solid rgba(200, 241, 105, 0.25)',
            background: 'linear-gradient(145deg, rgba(16, 36, 26, 0.92), rgba(7, 19, 13, 0.96))',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Cpu size={20} color="#c8f169" />
              <strong style={{ fontSize: '1.08rem', color: '#fff' }}>Interactive Hardware &amp; App Simulator</strong>
            </div>
            <SampleBadge>Live Q10 Model Simulation</SampleBadge>
          </div>

          {/* 4 Crop Selector */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 20 }}>
            {PRESETS.map((p) => {
              const active = preset.code === p.code;
              return (
                <button
                  key={p.code}
                  type="button"
                  onClick={() => setPreset(p)}
                  className={`btn btn--sm ${active ? 'btn--lime' : 'btn--ghost'}`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 20, alignItems: 'stretch' }}>
            {/* Controls */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, justifyContent: 'space-between' }}>
              <div>
                <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem', color: '#e5e7eb', marginBottom: 6 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Thermometer size={15} color="#c8f169" /> Sensor Temperature
                  </span>
                  <strong>{tempC}°C</strong>
                </label>
                <input
                  type="range"
                  min={2}
                  max={38}
                  value={tempC}
                  onChange={(e) => setTempC(Number(e.target.value))}
                  style={{ width: '100%', accentColor: '#c8f169' }}
                />
              </div>

              <div>
                <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem', color: '#e5e7eb', marginBottom: 6 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Droplets size={15} color="#38bdf8" /> Relative Humidity
                  </span>
                  <strong>{humPct}%</strong>
                </label>
                <input
                  type="range"
                  min={35}
                  max={98}
                  value={humPct}
                  onChange={(e) => setHumPct(Number(e.target.value))}
                  style={{ width: '100%', accentColor: '#38bdf8' }}
                />
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className={`btn btn--sm ${calibrated ? 'btn--ghost' : 'btn--lime'}`}
                  onClick={() => setCalibrated(true)}
                >
                  <CheckCircle2 size={14} /> {calibrated ? 'Calibrated ✓' : 'Calibrate'}
                </button>
                <button
                  type="button"
                  className={`btn btn--sm ${gasSpike ? 'btn--lime' : 'btn--ghost'}`}
                  onClick={() => setGasSpike((v) => !v)}
                >
                  <Zap size={14} /> {gasSpike ? 'Clear Gas Spike' : 'Simulate Sudden Spike'}
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setPreset(PRESETS[0]);
                    setTempC(24);
                    setHumPct(72);
                    setCalibrated(true);
                    setGasSpike(false);
                  }}
                >
                  <RotateCcw size={14} /> Reset
                </button>
              </div>
            </div>

            {/* Simulated OLED + Mobile App Output */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                style={{
                  fontFamily: 'monospace',
                  background: '#04121d',
                  border: '2px solid #1e3a5f',
                  borderRadius: 12,
                  padding: '12px 14px',
                  color: '#7dd3fc',
                  fontSize: '0.84rem',
                  lineHeight: 1.5,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid rgba(125,211,252,0.25)', paddingBottom: 4, marginBottom: 6 }}>
                  <span>CROPLINK · {preset.code}</span>
                  <span>{calibrated ? 'CAL:OK' : 'UNCAL'}</span>
                </div>
                <div>T: {tempC.toFixed(1)}C &nbsp; H: {humPct}% &nbsp; NH3: {sim.nh3}p</div>
                <div>LIFE: {sim.remText} ({sim.speed}x)</div>
                <div style={{ marginTop: 4, color: sim.level === 2 ? '#fca5a5' : sim.level === 1 ? '#fcd34d' : '#86efac', fontWeight: 700 }}>
                  {sim.statusText}
                </div>
              </div>

              <div
                style={{
                  borderRadius: 12,
                  padding: '12px 14px',
                  background: sim.level > 0 ? 'rgba(245, 158, 11, 0.14)' : 'rgba(200, 241, 105, 0.1)',
                  border: `1px solid ${sim.level === 2 ? 'rgba(248,113,113,0.5)' : sim.level === 1 ? 'rgba(251,191,36,0.45)' : 'rgba(200,241,105,0.35)'}`,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.75)' }}>Mobile App Freshness Sync</span>
                  <strong style={{ fontSize: '1.15rem', color: sim.level === 2 ? '#fca5a5' : '#c8f169' }}>
                    {sim.remText}
                  </strong>
                </div>
                {sim.level > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: '0.82rem', color: '#fde68a' }}>
                    <AlertTriangle size={14} /> App Notification: Sudden spoilage/temp risk detected — act now.
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
