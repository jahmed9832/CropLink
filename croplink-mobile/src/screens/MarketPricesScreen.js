import React, { useState, useEffect, useCallback } from 'react';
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
import api from '../api/agrisphereApi';

const CROPS = ['chili', 'chickpea', 'cucumber', 'garlic', 'sweet_pumpkin', 'tomato', 'potato', 'onion', 'brinjal', 'cabbage', 'rice'];
const MARKETS = ['National', 'Dhaka', 'Chattogram', 'Rajshahi', 'Bogura', 'Khulna'];

export default function MarketPricesScreen() {
  const { t, lang, user } = useAuth();
  const [selectedCrop, setSelectedCrop] = useState('chili');
  const [selectedMarket, setSelectedMarket] = useState('National');
  const [forecast, setForecast] = useState(null);
  const [todayPrices, setTodayPrices] = useState([]);
  const [radar, setRadar] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [watching, setWatching] = useState(false);

  const fetchData = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const [todayRes, forecastRes, radarRes] = await Promise.all([
        api.getTodayPrices(selectedMarket),
        api.getForecast(selectedCrop, selectedMarket),
        api.getDemandRadar(selectedCrop).catch(() => null),
      ]);
      if (todayRes) {
        setTodayPrices(Array.isArray(todayRes) ? todayRes : (todayRes.prices || []));
      }
      setForecast(forecastRes);
      if (Array.isArray(radarRes) && radarRes.length > 0) {
        setRadar(radarRes[0]);
      } else {
        setRadar(null);
      }
    } catch (err) {
      if (!silent) {
        setError(err.message || (lang === 'bn' ? 'বাজার দর লোড করা যায়নি।' : 'Failed to load market data.'));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [selectedCrop, selectedMarket, lang]);

  useEffect(() => {
    fetchData();
    const timer = setInterval(() => fetchData(true), 30000);
    return () => clearInterval(timer);
  }, [fetchData]);

  const handleWatchPrice = async () => {
    if (!user?.user_id || user?.role !== 'farmer') {
      Alert.alert(
        lang === 'bn' ? 'তথ্য' : 'Notice',
        lang === 'bn' ? 'দাম সতর্কতা শুধুমাত্র কৃষক একাউন্টের জন্য।' : 'Price alert watchlists are for farmer accounts.'
      );
      return;
    }
    setWatching(true);
    try {
      await api.watchAlert({
        farmer_id: user.user_id,
        crop: selectedCrop,
        market: selectedMarket,
        threshold_pct: 7,
      });
      Alert.alert(
        t.success,
        lang === 'bn'
          ? `${selectedMarket} বাজারে ${selectedCrop.toUpperCase()}-এর দাম ৭%+ বদলালে সতর্কতা পাবেন।`
          : `Watching ${selectedCrop.toUpperCase()} in ${selectedMarket} (7%+ move alert).`
      );
    } catch (err) {
      Alert.alert(t.error, err.message || 'Could not save watch');
    } finally {
      setWatching(false);
    }
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: 36 }]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={fetchData} tintColor={COLORS.cyan} />
      }
    >
      <View style={styles.headerBox}>
        <Text style={styles.title}>{t.forecastTitle}</Text>
        <Text style={styles.subtitle}>
          {lang === 'bn' ? 'দৈনিক বাজার রেট ও AI দ্বারা মূল্যের আগাম হিসাব' : 'Daily wholesale rates & ML future price projection'}
        </Text>
      </View>

      {/* Market Selector */}
      <Text style={styles.selectorLabel}>{t.market}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.scrollRow}>
        {MARKETS.map((m) => (
          <TouchableOpacity
            key={m}
            onPress={() => setSelectedMarket(m)}
            style={[styles.marketChip, selectedMarket === m && styles.marketChipActive]}
          >
            <Text style={[styles.marketText, selectedMarket === m && styles.marketTextActive]}>
              {m}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      {/* Crop Selector */}
      <Text style={styles.selectorLabel}>{t.crop}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.scrollRow}>
        {CROPS.map((c) => (
          <TouchableOpacity
            key={c}
            onPress={() => setSelectedCrop(c)}
            style={[styles.cropChip, selectedCrop === c && styles.cropChipActive]}
          >
            <Text style={[styles.cropText, selectedCrop === c && styles.cropTextActive]}>
              {c.toUpperCase()}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      {error ? (
        <View style={styles.errorBox}>
          <Ionicons name="alert-circle" size={16} color={COLORS.dangerRed} />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {loading && !forecast ? (
        <View style={styles.loaderBox}>
          <ActivityIndicator size="large" color={COLORS.cyan} />
          <Text style={styles.loaderText}>{t.loading}</Text>
        </View>
      ) : (
        <>
          {forecast && (
            <View style={{
              backgroundColor: forecast.is_synthetic ? 'rgba(255, 171, 0, 0.15)' : 'rgba(0, 242, 254, 0.15)',
              borderWidth: 1,
              borderColor: forecast.is_synthetic ? COLORS.warningOrange : COLORS.cyan,
              borderRadius: 8,
              padding: 10,
              marginBottom: 12,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
            }}>
              <Ionicons
                name={forecast.is_synthetic ? 'alert-circle-outline' : 'shield-checkmark-outline'}
                size={18}
                color={forecast.is_synthetic ? COLORS.warningOrange : COLORS.cyan}
              />
              <Text style={{
                color: forecast.is_synthetic ? COLORS.warningOrange : COLORS.cyan,
                fontSize: 12,
                flex: 1,
                fontWeight: '600',
              }}>
                {forecast.is_synthetic
                  ? (lang === 'bn' ? `সিন্থেটিক ডেটা (${forecast.data_source || 'synthetic'}) • বয়স: ${forecast.data_age_days ?? 0} দিন` : `Synthetic Data (${forecast.data_source || 'synthetic'}) • Age: ${forecast.data_age_days ?? 0}d`)
                  : (lang === 'bn' ? `বাস্তব বাজার ডেটা (উৎস: ${forecast.data_source})` : `Real Data (Source: ${forecast.data_source})`)}
              </Text>
            </View>
          )}

          {forecast && (
            <Card glow>
              <View style={styles.forecastHeader}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.cardSectionTitle}>
                    {selectedCrop.toUpperCase()} — {selectedMarket}
                  </Text>
                  <Text style={styles.forecastCurrent}>
                    {t.currentPrice}: <Text style={{ color: COLORS.cyan, fontWeight: '800' }}>৳{forecast.current_price != null ? forecast.current_price.toFixed(1) : '—'}/kg</Text>
                  </Text>
                </View>
                <Badge
                  label={forecast.trend === 'up' ? '▲ Trend Up' : forecast.trend === 'down' ? '▼ Trend Down' : '● Stable'}
                  variant={forecast.trend === 'up' ? 'green' : forecast.trend === 'down' ? 'red' : 'cyan'}
                />
              </View>

              <View style={styles.forecastBoxesRow}>
                <View style={styles.forecastBox}>
                  <Text style={styles.forecastBoxTitle}>📅 {t.forecast7d}</Text>
                  <Text style={styles.forecastPrice}>৳{forecast.h7?.base != null ? forecast.h7.base.toFixed(1) : '—'}</Text>
                  <Text style={styles.forecastRangeText}>
                    ({forecast.h7?.low != null ? forecast.h7.low.toFixed(1) : '—'} - {forecast.h7?.high != null ? forecast.h7.high.toFixed(1) : '—'})
                  </Text>
                </View>

                <View style={styles.forecastBox}>
                  <Text style={styles.forecastBoxTitle}>📅 {t.forecast14d}</Text>
                  <Text style={styles.forecastPrice}>৳{forecast.h14?.base != null ? forecast.h14.base.toFixed(1) : '—'}</Text>
                  <Text style={styles.forecastRangeText}>
                    ({forecast.h14?.low != null ? forecast.h14.low.toFixed(1) : '—'} - {forecast.h14?.high != null ? forecast.h14.high.toFixed(1) : '—'})
                  </Text>
                </View>
              </View>

              {user?.role === 'farmer' && (
                <TouchableOpacity
                  onPress={handleWatchPrice}
                  disabled={watching}
                  style={styles.watchBtn}
                  activeOpacity={0.8}
                >
                  <Ionicons name="notifications-outline" size={16} color={COLORS.cyan} />
                  <Text style={styles.watchBtnText}>
                    {watching
                      ? t.loading
                      : (lang === 'bn' ? 'দাম পরিবর্তনের অ্যালার্ট চালু করুন' : 'Enable Price Alert Watch')}
                  </Text>
                </TouchableOpacity>
              )}
            </Card>
          )}

          {/* Demand Radar Summary */}
          {radar && (
            <Card>
              <Text style={styles.radarTitle}>
                📡 {lang === 'bn' ? 'চাহিদা ও সরবরাহ রাডার' : 'Demand Radar'} ({selectedCrop.toUpperCase()})
              </Text>
              <View style={styles.radarRow}>
                <View style={styles.radarCol}>
                  <Text style={styles.radarLabel}>{lang === 'bn' ? 'নিশ্চিত চাহিদা' : 'Confirmed Demand'}</Text>
                  <Text style={styles.radarVal}>{radar.confirmed_demand_kg} kg</Text>
                </View>
                <View style={styles.radarCol}>
                  <Text style={styles.radarLabel}>{lang === 'bn' ? 'খোলা সরবরাহ' : 'Open Supply'}</Text>
                  <Text style={styles.radarVal}>{radar.open_supply_kg} kg</Text>
                </View>
                <View style={styles.radarCol}>
                  <Text style={styles.radarLabel}>{lang === 'bn' ? 'অতিরিক্ত ঝুঁকি' : 'Oversupply Risk'}</Text>
                  <Badge
                    label={String(radar.oversupply_risk || 'low').toUpperCase()}
                    variant={radar.oversupply_risk === 'high' ? 'red' : radar.oversupply_risk === 'medium' ? 'orange' : 'green'}
                  />
                </View>
              </View>
            </Card>
          )}

          <Text style={[styles.selectorLabel, { marginTop: 12 }]}>{t.todayPrices}</Text>
          <Card>
            {todayPrices.map((item, i) => {
              const priceVal = (item.price_bdt_kg ?? item.price) != null ? Number(item.price_bdt_kg ?? item.price).toFixed(1) : '—';
              const changeVal = Number(item.change_1d_pct ?? item.change_pct ?? 0);
              const marketText = item.market || selectedMarket || 'Dhaka';

              return (
                <View
                  key={i}
                  style={[
                    styles.priceItem,
                    i < todayPrices.length - 1 && styles.priceItemBorder,
                  ]}
                >
                  <View style={styles.cropInfoCol}>
                    <Text style={styles.cropTitleText}>{(item.crop || 'crop').toUpperCase()}</Text>
                    <Text style={styles.cropSubText}>{marketText}</Text>
                  </View>
                  <View style={styles.rateCol}>
                    <Text style={styles.rateVal}>৳{priceVal} / kg</Text>
                    <Text
                      style={[
                        styles.changeVal,
                        { color: changeVal >= 0 ? COLORS.neonGreen : COLORS.dangerRed },
                      ]}
                    >
                      {changeVal >= 0 ? `▲ +${changeVal}%` : `▼ ${changeVal}%`}
                    </Text>
                  </View>
                </View>
              );
            })}
          </Card>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16 },
  headerBox: { marginBottom: 16 },
  title: { fontSize: 20, fontWeight: '800', color: COLORS.textPrimary },
  subtitle: { fontSize: 13, color: COLORS.textMuted, marginTop: 4 },
  selectorLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.textSecondary,
    marginBottom: 8,
    textTransform: 'uppercase',
  },
  scrollRow: { flexDirection: 'row', marginBottom: 14 },
  marketChip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: COLORS.bgInput,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    marginRight: 8,
  },
  marketChipActive: { borderColor: COLORS.cyan, backgroundColor: 'rgba(0, 242, 254, 0.15)' },
  marketText: { color: COLORS.textSecondary, fontSize: 12, fontWeight: '600' },
  marketTextActive: { color: COLORS.cyan, fontWeight: '700' },
  cropChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: COLORS.bgInput,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    marginRight: 8,
  },
  cropChipActive: { borderColor: COLORS.neonGreen, backgroundColor: 'rgba(0, 230, 118, 0.15)' },
  cropText: { color: COLORS.textMuted, fontSize: 11, fontWeight: '600' },
  cropTextActive: { color: COLORS.neonGreen, fontWeight: '700' },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    padding: 10,
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
    borderRadius: 8,
    marginBottom: 12,
  },
  errorText: { color: COLORS.dangerRed, fontSize: 12, flex: 1 },
  loaderBox: { paddingVertical: 40, alignItems: 'center', gap: 10 },
  loaderText: { color: COLORS.textMuted, fontSize: 13 },
  forecastHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 16,
  },
  cardSectionTitle: { fontSize: 16, fontWeight: '800', color: COLORS.textPrimary },
  forecastCurrent: { fontSize: 12, color: COLORS.textSecondary, marginTop: 3 },
  forecastBoxesRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
  forecastBox: {
    flex: 1,
    minWidth: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    borderRadius: 12,
    padding: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  forecastBoxTitle: { fontSize: 11, color: COLORS.textMuted, fontWeight: '600', textAlign: 'center' },
  forecastPrice: { fontSize: 17, fontWeight: '800', color: COLORS.cyan, marginVertical: 4, textAlign: 'center' },
  forecastRangeText: { fontSize: 10, color: COLORS.textSecondary, textAlign: 'center' },
  watchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(14, 165, 233, 0.35)',
    backgroundColor: 'rgba(14, 165, 233, 0.08)',
  },
  watchBtnText: { color: COLORS.cyan, fontSize: 12.5, fontWeight: '700' },
  radarTitle: { fontSize: 14, fontWeight: '800', color: COLORS.textPrimary, marginBottom: 12 },
  radarRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  radarCol: { flex: 1, minWidth: 0, alignItems: 'center', gap: 4 },
  radarLabel: { fontSize: 10.5, color: COLORS.textMuted, textAlign: 'center' },
  radarVal: { fontSize: 14, fontWeight: '800', color: COLORS.textPrimary },
  priceItem: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, gap: 8 },
  priceItemBorder: { borderBottomWidth: 1, borderBottomColor: COLORS.borderLight },
  cropInfoCol: { flex: 1, minWidth: 0 },
  cropTitleText: { fontSize: 14, fontWeight: '700', color: COLORS.textPrimary },
  cropSubText: { fontSize: 11, color: COLORS.textMuted },
  rateCol: { alignItems: 'flex-end', flexShrink: 0 },
  rateVal: { fontSize: 14, fontWeight: '700', color: COLORS.cyan },
  changeVal: { fontSize: 11, fontWeight: '600' },
});
