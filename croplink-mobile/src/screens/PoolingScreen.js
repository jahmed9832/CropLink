import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
  RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import { COLORS } from '../constants/theme';
import Card from '../components/Card';
import Badge from '../components/Badge';
import GradientButton from '../components/GradientButton';
import api from '../api/agrisphereApi';

export default function PoolingScreen() {
  const { t, lang, user } = useAuth();
  const [demands, setDemands] = useState([]);
  const [selectedDemand, setSelectedDemand] = useState(null);
  const [poolPlan, setPoolPlan] = useState(null);
  const [loading, setLoading] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [ordering, setOrdering] = useState(false);
  const [error, setError] = useState('');

  const loadDemands = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const res = await api.getDemands();
      if (res && Array.isArray(res)) {
        setDemands(res.filter((d) => !d.status || d.status === 'open'));
      } else if (res && res.demands) {
        setDemands(res.demands);
      } else {
        setDemands([]);
      }
    } catch (err) {
      if (!silent) {
        setError(err.message || (lang === 'bn' ? 'চাহিদা তালিকা লোড করা যায়নি।' : 'Failed to load open demands.'));
        setDemands([]);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    loadDemands();
    const timer = setInterval(() => loadDemands(true), 30000);
    return () => clearInterval(timer);
  }, [loadDemands]);

  const handleGeneratePool = async (demand) => {
    setSelectedDemand(demand);
    setPlanning(true);
    setPoolPlan(null);
    try {
      const res = await api.createPoolPlan(demand.id);
      setPoolPlan(res);
    } catch (err) {
      Alert.alert(
        lang === 'bn' ? 'পুল পরিকল্পনা ত্রুটি' : 'Pool Plan Error',
        err.message || (lang === 'bn' ? 'পুল পরিকল্পনা তৈরি করা যায়নি।' : 'Failed to generate pool plan.')
      );
    } finally {
      setPlanning(false);
    }
  };

  const handleCreateOrder = async () => {
    if (!selectedDemand || !poolPlan?.allocations?.length) return;
    setOrdering(true);
    try {
      const payload = {
        demand_id: selectedDemand.id,
        allocations: poolPlan.allocations.map((a) => ({
          lot_id: a.lot_id,
          farmer_id: a.farmer_id,
          allocated_kg: a.allocated_kg,
        })),
        agreed_price: selectedDemand.price_per_kg ?? selectedDemand.target_price_bdt ?? 80,
      };
      const order = await api.createOrder(payload);
      Alert.alert(
        t.success,
        lang === 'bn'
          ? `অর্ডার নিশ্চিত হয়েছে! অর্ডার আইডি: ${order.id}`
          : `Order confirmed! ID: ${order.id}`
      );
      setPoolPlan(null);
      setSelectedDemand(null);
      loadDemands();
    } catch (err) {
      Alert.alert(t.error, err.message || 'Could not create order');
    } finally {
      setOrdering(false);
    }
  };

  const canConfirmOrder = Boolean(
    poolPlan?.allocations?.length &&
    (user?.role === 'admin' ||
      (user?.role === 'buyer' && selectedDemand?.buyer_id === user?.user_id) ||
      poolPlan.allocations.every((a) => a.farmer_id === user?.user_id))
  );

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: 36 }]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={loadDemands} tintColor={COLORS.cyan} />
      }
    >
      <View style={styles.headerBox}>
        <Text style={styles.title}>{t.poolTitle}</Text>
        <Text style={styles.subtitle}>{t.poolSubtitle}</Text>
      </View>

      <Text style={styles.sectionTitle}>
        {lang === 'bn' ? 'খোলা পাইকারি চাহিদা (Bulk Demands)' : 'Open Bulk Demands'}
      </Text>

      {error ? (
        <View style={styles.errorBox}>
          <Ionicons name="alert-circle" size={16} color={COLORS.dangerRed} />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {loading && demands.length === 0 ? (
        <ActivityIndicator size="large" color={COLORS.cyan} style={{ marginVertical: 30 }} />
      ) : demands.length === 0 ? (
        <Card>
          <View style={{ alignItems: 'center', paddingVertical: 20 }}>
            <Ionicons name="cube-outline" size={38} color={COLORS.textMuted} />
            <Text style={{ color: COLORS.textSecondary, marginTop: 10, fontSize: 13.5, textAlign: 'center' }}>
              {lang === 'bn'
                ? 'এই মুহূর্তে কোনো খোলা পাইকারি চাহিদা নেই। রিফ্রেশ করতে নিচে টানুন।'
                : 'No open bulk demands available right now. Pull down to refresh.'}
            </Text>
          </View>
        </Card>
      ) : (
        demands.map((d) => (
          <Card key={d.id} glow={selectedDemand?.id === d.id}>
            <View style={styles.demandHeader}>
              <View style={{ flex: 1, marginRight: 8 }}>
                <Text style={styles.buyerName}>{d.buyer_name || 'Verified Buyer'}</Text>
                <Text style={styles.cropTag}>
                  {d.crop?.toUpperCase()} • Grade {d.min_grade || d.grade || 'C'} • 📍 {typeof d.location === 'object' ? (d.location?.district || d.location?.address || 'Dhaka') : (d.location || d.destination || 'Dhaka')}
                </Text>
              </View>
              <Badge label={`৳${d.price_per_kg ?? d.target_price_bdt}/kg`} variant="green" />
            </View>

            <View style={styles.qtyRow}>
              <Text style={styles.qtyLabel}>
                {lang === 'bn' ? 'চাহিদার পরিমাণ:' : 'Required Volume:'}
              </Text>
              <Text style={styles.qtyVal}>{d.min_quantity_kg || d.quantity_kg} – {d.quantity_kg} kg</Text>
            </View>

            <GradientButton
              title={planning && selectedDemand?.id === d.id ? t.loading : t.combineSupply}
              onPress={() => handleGeneratePool(d)}
              loading={planning && selectedDemand?.id === d.id}
              style={{ marginTop: 12 }}
            />
          </Card>
        ))
      )}

      {poolPlan && (
        <View style={styles.planContainer}>
          <Text style={[styles.sectionTitle, { color: COLORS.cyan }]}>
            🤝 {lang === 'bn' ? 'যৌথ পুলিং বাস্তবায়ন পরিকল্পনা' : 'Cooperative Fulfillment Plan'}
          </Text>

          <Card glow>
            <View style={styles.statBanner}>
              <View style={styles.bannerCol}>
                <Text style={styles.bannerLabel}>
                  {lang === 'bn' ? 'মোট যৌথ ফসল' : 'Total Volume'}
                </Text>
                <Text style={styles.bannerVal}>{poolPlan.pooled_kg} kg</Text>
              </View>
              <View style={styles.divider} />
              <View style={styles.bannerCol}>
                <Text style={styles.bannerLabel}>
                  {lang === 'bn' ? 'পূরণ হার' : 'Fill Rate'}
                </Text>
                <Text style={[styles.bannerVal, { color: COLORS.neonGreen }]}>
                  {poolPlan.fill_rate_pct}%
                </Text>
              </View>
            </View>

            <View style={[styles.qtyRow, { marginTop: 10 }]}>
              <Text style={styles.qtyLabel}>
                {lang === 'bn' ? 'প্রয়োজনীয় পরিমাণ:' : 'Required Volume:'}
              </Text>
              <Text style={styles.qtyVal}>{poolPlan.required_kg} kg</Text>
            </View>

            <Text style={styles.allocHeader}>
              {lang === 'bn' ? 'অংশগ্রহণকারী কৃষকদের বরাদ্দ ও পাওনা:' : 'Farmer Allocation & Payout:'}
            </Text>

            {(!poolPlan.allocations || poolPlan.allocations.length === 0) ? (
              <Text style={{ color: COLORS.textMuted, fontSize: 12.5, paddingVertical: 8 }}>
                {lang === 'bn'
                  ? 'এই চাহিদার জন্য উপযুক্ত খোলা লট পাওয়া যায়নি।'
                  : 'No compatible open lots matched this demand yet.'}
              </Text>
            ) : (
              poolPlan.allocations.map((a, idx) => (
                <View key={idx} style={styles.allocRow}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <Text style={styles.farmerName}>
                      {a.farmer_id === user?.user_id ? (lang === 'bn' ? 'আপনার অংশ (You)' : 'Your Share') : a.farmer_id}
                    </Text>
                    <Text style={styles.allocKg}>{a.allocated_kg} kg</Text>
                    {a.logistics_share > 0 && (
                      <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                        {lang === 'bn' ? 'পরিবহন খরচ অংশ:' : 'Logistics share:'} ৳{a.logistics_share}
                      </Text>
                    )}
                  </View>
                  <Text style={styles.allocMoney}>
                    ৳{Math.round(a.expected_payment || 0).toLocaleString()}
                  </Text>
                </View>
              ))
            )}

            {canConfirmOrder && (
              <GradientButton
                title={lang === 'bn' ? 'অর্ডার নিশ্চিত করুন' : 'Confirm & Create Order'}
                onPress={handleCreateOrder}
                loading={ordering}
                style={{ marginTop: 14 }}
              />
            )}
          </Card>
        </View>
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
  sectionTitle: { fontSize: 15, fontWeight: '700', color: COLORS.textPrimary, marginBottom: 12 },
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
  demandHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 },
  buyerName: { fontSize: 15, fontWeight: '800', color: COLORS.textPrimary },
  cropTag: { fontSize: 12, color: COLORS.cyan, marginTop: 3 },
  qtyRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  qtyLabel: { fontSize: 12, color: COLORS.textMuted },
  qtyVal: { fontSize: 14, fontWeight: '700', color: COLORS.textPrimary },
  planContainer: { marginTop: 18 },
  statBanner: {
    flexDirection: 'row',
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
    borderRadius: 12,
    paddingVertical: 12,
    marginBottom: 14,
  },
  bannerCol: { flex: 1, minWidth: 0, alignItems: 'center', paddingHorizontal: 4 },
  bannerLabel: { fontSize: 11, color: COLORS.textMuted },
  bannerVal: { fontSize: 18, fontWeight: '800', color: COLORS.cyan, marginTop: 3 },
  divider: { width: 1, height: 24, backgroundColor: COLORS.borderLight },
  allocHeader: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary, marginBottom: 8, marginTop: 8 },
  allocRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderLight,
  },
  farmerName: { fontSize: 14, fontWeight: '700', color: COLORS.textPrimary },
  allocKg: { fontSize: 11, color: COLORS.textMuted },
  allocMoney: { fontSize: 15, fontWeight: '800', color: COLORS.neonGreen },
});
