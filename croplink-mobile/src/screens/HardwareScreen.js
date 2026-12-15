import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import { COLORS } from '../constants/theme';
import Card from '../components/Card';
import Badge from '../components/Badge';
import GradientButton from '../components/GradientButton';
import api, { RENDER_SERVER_URL, LOCAL_SERVER_URL } from '../api/agrisphereApi';

const PRESETS = [
  { code: 'VEG', idx: 0, labelBn: 'শাকসবজি', labelEn: 'Vegetables', icon: 'leaf-outline' },
  { code: 'FRUIT', idx: 1, labelBn: 'ফলমূল', labelEn: 'Fruits', icon: 'nutrition-outline' },
  { code: 'MILK', idx: 2, labelBn: 'দুধ ও তরল', labelEn: 'Milk / Liquid', icon: 'water-outline' },
  { code: 'GRAIN', idx: 3, labelBn: 'শস্য ও ডাল', labelEn: 'Grains', icon: 'apps-outline' },
];

export default function HardwareScreen() {
  const { lang } = useAuth();
  const [devices, setDevices] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sendingCmd, setSendingCmd] = useState('');
  const [error, setError] = useState('');
  const lastEpisodeRef = useRef(null);

  const checkSuddenAlert = useCallback(
    (rep) => {
      if (!rep?.alert) return;
      const lvl = Number(rep.alert.level || 0);
      const ep = rep.alert.episode;
      if (lvl > 0 && ep && ep !== lastEpisodeRef.current) {
        lastEpisodeRef.current = ep;
        const title =
          lvl >= 2
            ? lang === 'bn'
              ? 'জরুরি সেন্সর সতর্কতা!'
              : 'Critical Sensor Alert!'
            : lang === 'bn'
              ? 'হঠাৎ পরিবর্তনের সতর্কতা'
              : 'Sudden Change Alert';
        const body =
          (lang === 'bn' ? rep.shelf_life?.advice_bn : rep.shelf_life?.advice_en) ||
          rep.alert.text ||
          'Check stored produce immediately.';
        Alert.alert(title, body);
      }
    },
    [lang]
  );

  const fetchDevices = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.getHardwareDevices();
        const list = Array.isArray(res?.devices) ? res.devices : [];
        setDevices(list);
        setError('');
        if (list.length > 0) {
          const activeId = selectedId && list.some((d) => d.device_id === selectedId)
            ? selectedId
            : list[0].device_id;
          if (!selectedId || selectedId !== activeId) setSelectedId(activeId);
          const current = list.find((d) => d.device_id === activeId) || list[0];
          setReport(current);
          checkSuddenAlert(current);
        } else {
          setReport(null);
        }
      } catch (err) {
        if (!silent) {
          setError(err.message || (lang === 'bn' ? 'ডিভাইসের তথ্য পাওয়া যায়নি।' : 'Could not fetch hardware status.'));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [selectedId, lang, checkSuddenAlert]
  );

  useEffect(() => {
    fetchDevices(false);
    const timer = setInterval(() => fetchDevices(true), 5000);

    let ws = null;
    let closed = false;
    try {
      const wsBase = (api.baseUrl && api.baseUrl.startsWith('http://') ? LOCAL_SERVER_URL : RENDER_SERVER_URL)
        .replace(/^https:/, 'wss:')
        .replace(/^http:/, 'ws:');
      const tok = encodeURIComponent(api.token || '');
      ws = new WebSocket(`${wsBase}/ws/app?token=${tok}`);
      ws.onmessage = (ev) => {
        if (closed) return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'snapshot' && Array.isArray(msg.devices)) {
            setDevices(msg.devices);
            if (msg.devices.length > 0) {
              const cur = (selectedId && msg.devices.find((d) => d.device_id === selectedId)) || msg.devices[0];
              setSelectedId(cur.device_id);
              setReport(cur);
              checkSuddenAlert(cur);
            }
          } else if (msg.type === 'report' && msg.report) {
            const rep = msg.report;
            setDevices((prev) => {
              const exists = prev.some((d) => d.device_id === rep.device_id);
              return exists ? prev.map((d) => (d.device_id === rep.device_id ? rep : d)) : [rep, ...prev];
            });
            if (!selectedId || rep.device_id === selectedId) {
              setSelectedId(rep.device_id);
              setReport(rep);
              checkSuddenAlert(rep);
            }
          }
        } catch (_) {}
      };
    } catch (_) {}

    return () => {
      closed = true;
      clearInterval(timer);
      try {
        ws && ws.close();
      } catch (_) {}
    };
  }, [fetchDevices, selectedId, checkSuddenAlert]);

  const sendCommand = async (cmd, extra = {}) => {
    if (!report?.device_id || sendingCmd) return;
    setSendingCmd(cmd);
    try {
      const res = await api.sendHardwareCommand(report.device_id, { cmd, ...extra });
      if (res?.report) {
        setReport(res.report);
      }
      if (cmd === 'calibrate') {
        Alert.alert(
          lang === 'bn' ? 'ক্যালিব্রেশন পাঠানো হয়েছে' : 'Calibration Queued',
          lang === 'bn'
            ? 'ডিভাইসে ক্যালিব্রেশন কমান্ড পাঠানো হয়েছে। কয়েক সেকেন্ডে আপডেট হবে।'
            : 'Calibration command sent to your device. It will update in a few seconds.'
        );
      }
    } catch (err) {
      Alert.alert(
        lang === 'bn' ? 'ত্রুটি' : 'Error',
        err.message || (lang === 'bn' ? 'কমান্ড পাঠানো যায়নি।' : 'Failed to send command.')
      );
    } finally {
      setSendingCmd('');
    }
  };

  const shelf = report?.shelf_life;
  const sensors = report?.sensors || {};
  const alertObj = report?.alert || {};
  const alertLevel = Number(alertObj.level || 0);

  const getShelfBadgeVariant = (status) => {
    if (status === 'critical') return 'orange';
    if (status === 'warning') return 'cyan';
    return 'green';
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: 36 }]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={() => fetchDevices(false)} tintColor={COLORS.cyan} />
      }
    >
      <View style={styles.headerBox}>
        <Text style={styles.title}>
          {lang === 'bn' ? 'স্মার্ট স্টোরেজ ডিভাইস' : 'Smart Storage Device'}
        </Text>
        <Text style={styles.subtitle}>
          {lang === 'bn'
            ? 'লাইভ সেন্সর রিপোর্ট, ক্যালিব্রেশন ও ফসল ভালো থাকার সময়'
            : 'Live ESP32 sensor report, calibration & crop freshness timer'}
        </Text>
      </View>

      {error ? (
        <View style={styles.errorBox}>
          <Ionicons name="alert-circle" size={16} color={COLORS.dangerRed} />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {loading && !report ? (
        <Card>
          <View style={styles.emptyBox}>
            <ActivityIndicator size="large" color={COLORS.cyan} />
            <Text style={styles.emptySub}>
              {lang === 'bn' ? 'ডিভাইস খোঁজা হচ্ছে...' : 'Checking connected devices...'}
            </Text>
          </View>
        </Card>
      ) : !report ? (
        <Card glow>
          <View style={styles.emptyBox}>
            <Ionicons name="hardware-chip-outline" size={46} color={COLORS.cyan} />
            <Text style={styles.emptyTitle}>
              {lang === 'bn' ? 'এখনো কোনো ডিভাইস যুক্ত নেই' : 'No Hardware Device Connected Yet'}
            </Text>
            <Text style={styles.emptySub}>
              {lang === 'bn'
                ? 'আপনার CropLink ESP32 সেন্সরটি Wi-Fi-তে চালু করুন। ডিভাইস থেকে ডেটা এলেই এখানে লাইভ তাপমাত্রা, আর্দ্রতা, ক্যালিব্রেশন ও ফসল ভালো থাকার সময় দেখাবে।'
                : 'Power on your CropLink ESP32 sensor and connect it to Wi-Fi. As soon as it sends telemetry, live temperature, humidity, calibration, and crop shelf-life will appear here.'}
            </Text>
          </View>
        </Card>
      ) : (
        <>
          {/* Device Selector if multiple */}
          {devices.length > 1 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
              {devices.map((d) => {
                const active = d.device_id === report.device_id;
                return (
                  <TouchableOpacity
                    key={d.device_id}
                    style={[styles.devChip, active && styles.devChipActive]}
                    onPress={() => {
                      setSelectedId(d.device_id);
                      setReport(d);
                    }}
                  >
                    <Text style={[styles.devChipText, active && styles.devChipTextActive]}>
                      {d.name || d.device_id}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          )}

          {/* Sudden Change / Alert Banner */}
          {alertLevel > 0 && (
            <View style={[styles.alertBanner, alertLevel >= 2 && styles.alertBannerCrit]}>
              <Ionicons
                name="warning"
                size={20}
                color={alertLevel >= 2 ? '#FF5252' : '#F59E0B'}
              />
              <View style={{ flex: 1 }}>
                <Text style={styles.alertTitle}>
                  {alertLevel >= 2
                    ? (lang === 'bn' ? 'জরুরি সতর্কতা!' : 'CRITICAL ALERT')
                    : (lang === 'bn' ? 'হঠাৎ পরিবর্তনের সতর্কতা' : 'SUDDEN CHANGE ALERT')}
                </Text>
                <Text style={styles.alertBody}>
                  {alertObj.text}
                  {(alertObj.reasons || []).length > 0 ? ` (${alertObj.reasons.join(', ')})` : ''}
                </Text>
              </View>
            </View>
          )}

          {/* Connection + Calibration Status */}
          <Card glow>
            <View style={styles.statusHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.deviceName}>{report.name || report.device_id}</Text>
                <Text style={styles.deviceMeta}>
                  ID: {report.device_id} {report.fw ? `• v${report.fw}` : ''}
                </Text>
              </View>
              <Badge
                label={report.online ? (lang === 'bn' ? 'অনলাইন' : 'ONLINE') : (lang === 'bn' ? 'অফলাইন' : 'OFFLINE')}
                variant={report.online ? 'green' : 'orange'}
              />
            </View>

            <View style={styles.calibRow}>
              <View style={styles.calibPill}>
                <Ionicons
                  name={report.calibrated ? 'checkmark-circle' : 'time-outline'}
                  size={15}
                  color={report.calibrated ? COLORS.neonGreen : COLORS.warningOrange}
                />
                <Text style={styles.calibText}>
                  {report.calibrating
                    ? (lang === 'bn' ? 'ক্যালিব্রেশন চলছে...' : 'Calibrating...')
                    : report.calibrated
                      ? (lang === 'bn' ? 'ক্যালিব্রেটেড ✓' : 'Calibrated ✓')
                      : (lang === 'bn' ? 'ক্যালিব্রেট করা হয়নি' : 'Not Calibrated')}
                </Text>
              </View>

              {report.last_seen_seconds_ago != null && (
                <Text style={styles.lastSeen}>
                  {lang === 'bn'
                    ? `${report.last_seen_seconds_ago} সে. আগে আপডেট`
                    : `Updated ${report.last_seen_seconds_ago}s ago`}
                </Text>
              )}
            </View>

            {/* Live Sensors */}
            <View style={styles.sensorGrid}>
              <View style={styles.sensorItem}>
                <Ionicons name="thermometer-outline" size={20} color={COLORS.cyan} />
                <Text style={styles.sensorVal}>
                  {sensors.temp_c != null ? `${Number(sensors.temp_c).toFixed(1)}°C` : '—'}
                </Text>
                <Text style={styles.sensorLabel}>{lang === 'bn' ? 'তাপমাত্রা' : 'Temp'}</Text>
              </View>
              <View style={styles.sensorDivider} />
              <View style={styles.sensorItem}>
                <Ionicons name="water-outline" size={20} color={COLORS.cyan} />
                <Text style={styles.sensorVal}>
                  {sensors.hum_pct != null ? `${Math.round(sensors.hum_pct)}%` : '—'}
                </Text>
                <Text style={styles.sensorLabel}>{lang === 'bn' ? 'আর্দ্রতা' : 'Humidity'}</Text>
              </View>
              <View style={styles.sensorDivider} />
              <View style={styles.sensorItem}>
                <Ionicons name="pulse-outline" size={20} color={COLORS.neonGreen} />
                <Text style={styles.sensorVal}>
                  {sensors.nh3_ppm != null ? `${Number(sensors.nh3_ppm).toFixed(1)}` : '—'}
                </Text>
                <Text style={styles.sensorLabel}>NH3 ppm</Text>
              </View>
            </View>
          </Card>

          {/* 4 Crop Presets Selector */}
          <Card style={{ marginTop: 12 }}>
            <Text style={styles.sectionLabel}>
              {lang === 'bn' ? 'সংরক্ষিত ফসলের ধরন (ডিভাইস ও অ্যাপ সিঙ্ক):' : 'Stored Crop Type (Synced with Device):'}
            </Text>
            <View style={styles.cropGrid}>
              {PRESETS.map((p) => {
                const active = report.selected_crop === p.code;
                return (
                  <TouchableOpacity
                    key={p.code}
                    style={[styles.cropBtn, active && styles.cropBtnActive]}
                    onPress={() => sendCommand('set_profile', { idx: p.idx, crop: p.code })}
                    disabled={!!sendingCmd}
                    activeOpacity={0.75}
                  >
                    <Ionicons
                      name={p.icon}
                      size={18}
                      color={active ? '#06121E' : COLORS.cyan}
                    />
                    <Text style={[styles.cropBtnText, active && styles.cropBtnTextActive]}>
                      {lang === 'bn' ? p.labelBn : p.labelEn}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </Card>

          {/* Shelf-Life Card: "Kotokkhon valo thakbe" */}
          {shelf && (
            <Card glow style={{ marginTop: 12 }}>
              <View style={styles.shelfHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.shelfTitle}>
                    {lang === 'bn' ? 'এই তাপমাত্রায় ভালো থাকবে' : 'Estimated Freshness'}
                  </Text>
                  <Text style={styles.shelfBig}>
                    {lang === 'bn' ? shelf.remaining_txt_bn : shelf.remaining_txt_en}
                  </Text>
                </View>
                <Badge
                  label={
                    shelf.status === 'critical'
                      ? (lang === 'bn' ? 'ঝুঁকিপূর্ণ' : 'CRITICAL')
                      : shelf.status === 'warning'
                        ? (lang === 'bn' ? 'সতর্কতা' : 'WARNING')
                        : (lang === 'bn' ? 'নিরাপদ' : 'FRESH')
                  }
                  variant={getShelfBadgeVariant(shelf.status)}
                />
              </View>

              <Text style={styles.shelfMeta}>
                {lang === 'bn'
                  ? `নির্বাচিত ফসল: ${shelf.crop_name_bn} • নিরাপদ সীমা: ${shelf.temp_min}°C – ${shelf.temp_max}°C`
                  : `Crop: ${shelf.crop_name_en} • Safe range: ${shelf.temp_min}°C – ${shelf.temp_max}°C`}
              </Text>
              <Text style={styles.adviceText}>
                {lang === 'bn' ? shelf.advice_bn : shelf.advice_en}
              </Text>
            </Card>
          )}

          {/* Device Actions: Calibrate & Mute */}
          <View style={styles.actionsRow}>
            <View style={{ flex: 1 }}>
              <GradientButton
                title={
                  sendingCmd === 'calibrate'
                    ? (lang === 'bn' ? 'পাঠানো হচ্ছে...' : 'Sending...')
                    : (lang === 'bn' ? 'Calibrate করুন' : 'Calibrate Device')
                }
                onPress={() => sendCommand('calibrate')}
                loading={sendingCmd === 'calibrate'}
              />
            </View>
            <TouchableOpacity
              style={styles.muteBtn}
              onPress={() => sendCommand('mute')}
              disabled={!!sendingCmd}
              activeOpacity={0.75}
            >
              <Ionicons
                name={report.muted ? 'volume-mute-outline' : 'volume-high-outline'}
                size={18}
                color={COLORS.cyan}
              />
              <Text style={styles.muteText}>
                {report.muted
                  ? (lang === 'bn' ? 'আনমিউট' : 'Unmute')
                  : (lang === 'bn' ? 'মিউট অ্যালার্ম' : 'Mute Alarm')}
              </Text>
            </TouchableOpacity>
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16 },
  headerBox: { marginBottom: 14 },
  title: { fontSize: 21, fontWeight: '800', color: COLORS.textPrimary },
  subtitle: { fontSize: 12.5, color: COLORS.textSecondary, marginTop: 4 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 10,
    backgroundColor: 'rgba(255, 82, 82, 0.1)',
    marginBottom: 12,
  },
  errorText: { color: COLORS.dangerRed, fontSize: 12.5, flex: 1 },
  emptyBox: { alignItems: 'center', paddingVertical: 26, paddingHorizontal: 12 },
  emptyTitle: { fontSize: 16, fontWeight: '800', color: COLORS.textPrimary, marginTop: 12, textAlign: 'center' },
  emptySub: { fontSize: 13, color: COLORS.textSecondary, textAlign: 'center', marginTop: 8, lineHeight: 20 },
  devChip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: COLORS.bgInput,
    marginRight: 8,
  },
  devChipActive: { backgroundColor: COLORS.cyan, borderColor: COLORS.cyan },
  devChipText: { color: COLORS.textSecondary, fontSize: 12.5, fontWeight: '700' },
  devChipTextActive: { color: '#06121E' },
  alertBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.45)',
    backgroundColor: 'rgba(245, 158, 11, 0.12)',
    marginBottom: 12,
  },
  alertBannerCrit: {
    borderColor: 'rgba(255, 82, 82, 0.55)',
    backgroundColor: 'rgba(255, 82, 82, 0.14)',
  },
  alertTitle: { color: COLORS.textPrimary, fontSize: 13, fontWeight: '800' },
  alertBody: { color: COLORS.textSecondary, fontSize: 12, marginTop: 2 },
  statusHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  deviceName: { fontSize: 16, fontWeight: '800', color: COLORS.textPrimary },
  deviceMeta: { fontSize: 11.5, color: COLORS.textMuted, marginTop: 2 },
  calibRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
    marginBottom: 12,
    gap: 8,
  },
  calibPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
  },
  calibText: { color: COLORS.textPrimary, fontSize: 12, fontWeight: '600' },
  lastSeen: { color: COLORS.textMuted, fontSize: 11.5 },
  sensorGrid: {
    flexDirection: 'row',
    backgroundColor: 'rgba(255, 255, 255, 0.03)',
    borderRadius: 12,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  sensorItem: { flex: 1, alignItems: 'center', gap: 4 },
  sensorVal: { fontSize: 17, fontWeight: '800', color: COLORS.textPrimary },
  sensorLabel: { fontSize: 11, color: COLORS.textMuted },
  sensorDivider: { width: 1, backgroundColor: COLORS.borderLight },
  sectionLabel: { color: COLORS.textSecondary, fontSize: 12.5, fontWeight: '700', marginBottom: 10 },
  cropGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  cropBtn: {
    width: '48%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 11,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: COLORS.bgInput,
  },
  cropBtnActive: { backgroundColor: COLORS.cyan, borderColor: COLORS.cyan },
  cropBtnText: { color: COLORS.textPrimary, fontSize: 13, fontWeight: '700', flexShrink: 1 },
  cropBtnTextActive: { color: '#06121E' },
  shelfHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  shelfTitle: { color: COLORS.textSecondary, fontSize: 12, fontWeight: '600' },
  shelfBig: { color: COLORS.neonGreen, fontSize: 26, fontWeight: '900', marginTop: 2 },
  shelfMeta: { color: COLORS.textMuted, fontSize: 12, marginTop: 10 },
  adviceText: { color: COLORS.textPrimary, fontSize: 13, marginTop: 6, lineHeight: 19 },
  actionsRow: { flexDirection: 'row', gap: 10, marginTop: 14, alignItems: 'center' },
  muteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
  },
  muteText: { color: COLORS.textPrimary, fontSize: 12.5, fontWeight: '700' },
});
