import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  Modal,
  TextInput,
  Alert,
  KeyboardAvoidingView,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import { COLORS } from '../constants/theme';
import Card from '../components/Card';
import Badge from '../components/Badge';
import GradientButton from '../components/GradientButton';
import api from '../api/agrisphereApi';

const CROPS = ['chili', 'chickpea', 'cucumber', 'garlic', 'sweet_pumpkin', 'tomato', 'potato', 'onion', 'brinjal', 'cabbage', 'rice'];
const GRADES = ['A', 'B', 'C'];

export default function DashboardScreen({ onNavigate }) {
  const { user, t, lang } = useAuth();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [todayPrices, setTodayPrices] = useState([]);
  const [weather, setWeather] = useState(null);
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState(null);

  // Quick Post Modal (Lot for Farmer / Demand for Buyer)
  const [modalVisible, setModalVisible] = useState(false);
  const [formCrop, setFormCrop] = useState('chili');
  const [formQty, setFormQty] = useState('500');
  const [formGrade, setFormGrade] = useState('A');
  const [formPrice, setFormPrice] = useState('85');
  const [submitting, setSubmitting] = useState(false);

  const displayName =
    user?.profile?.name ||
    user?.name ||
    (user?.role === 'buyer' ? t.buyer : t.farmer);
  const rawLocation = user?.profile?.location || user?.district || 'Dhaka';
  const displayDistrict =
    typeof rawLocation === 'object'
      ? (rawLocation.district || (rawLocation.lat != null && rawLocation.lon != null ? `${Number(rawLocation.lat).toFixed(2)}, ${Number(rawLocation.lon).toFixed(2)}` : 'Dhaka'))
      : rawLocation;
  const locationPayload =
    typeof rawLocation === 'object'
      ? (rawLocation.lat != null && rawLocation.lon != null ? { lat: rawLocation.lat, lon: rawLocation.lon, district: rawLocation.district } : { district: rawLocation.district || 'Dhaka' })
      : { district: String(rawLocation || 'Dhaka') };

  const fetchDashboardData = useCallback(async () => {
    setLoading(true);
    try {
      const [pricesRes, wxRes, dashRes] = await Promise.all([
        api.getTodayPrices().catch(() => null),
        api.getWeather(displayDistrict).catch(() => null),
        user?.user_id && user?.role === 'buyer'
          ? api.getBuyerDashboard(user.user_id).catch(() => null)
          : user?.user_id && user?.role === 'farmer'
            ? api.getFarmerDashboard(user.user_id).catch(() => null)
            : Promise.resolve(null),
      ]);

      if (pricesRes) {
        const raw = Array.isArray(pricesRes) ? pricesRes : pricesRes.prices || [];
        setTodayPrices(raw.slice(0, 5));
      }
      if (wxRes) setWeather(wxRes);
      if (dashRes) setSummary(dashRes);
    } finally {
      setLoading(false);
    }
  }, [user, displayDistrict]);

  useEffect(() => {
    fetchDashboardData();
    const timer = setInterval(fetchDashboardData, 30000);
    return () => clearInterval(timer);
  }, [fetchDashboardData]);

  const handleQuickPost = async () => {
    const qtyNum = parseFloat(formQty);
    if (!qtyNum || qtyNum <= 0) {
      Alert.alert(t.error, lang === 'bn' ? 'সঠিক পরিমাণ (কেজি) দিন' : 'Enter a valid quantity in kg');
      return;
    }
    setSubmitting(true);
    try {
      if (user?.role === 'buyer') {
        const priceNum = parseFloat(formPrice);
        if (!priceNum || priceNum <= 0) {
          Alert.alert(t.error, lang === 'bn' ? 'সঠিক দাম দিন' : 'Enter a valid price');
          setSubmitting(false);
          return;
        }
        await api.createDemand({
          buyer_id: user.user_id,
          crop: formCrop,
          quantity_kg: qtyNum,
          min_quantity_kg: Math.min(qtyNum, Math.max(1, Math.round(qtyNum * 0.5))),
          min_grade: formGrade,
          price_per_kg: priceNum,
          location: locationPayload,
        });
        Alert.alert(
          t.success,
          lang === 'bn' ? 'আপনার চাহিদা প্রকাশিত হয়েছে!' : 'Buyer demand published!'
        );
      } else {
        await api.createLot({
          farmer_id: user.user_id,
          crop: formCrop,
          quantity_kg: qtyNum,
          grade: formGrade,
          location: locationPayload,
        });
        Alert.alert(
          t.success,
          lang === 'bn' ? 'আপনার ফসলের লট যুক্ত হয়েছে!' : 'Harvest lot listed!'
        );
      }
      setModalVisible(false);
      fetchDashboardData();
    } catch (err) {
      Alert.alert(t.error, err.message || 'Failed');
    } finally {
      setSubmitting(false);
    }
  };

  // Real metrics computed directly from backend responses
  const isBuyer = user?.role === 'buyer';
  const stat1Val = isBuyer
    ? (summary?.demands_by_status?.open ?? summary?.open_demands?.length ?? 0)
    : (summary?.lots_by_status?.open ?? summary?.open_lots?.length ?? 0);
  const stat1Label = isBuyer
    ? (lang === 'bn' ? 'খোলা চাহিদা' : 'Open Demands')
    : t.activeLots;

  const farmerOffersSum = Array.isArray(summary?.open_lots)
    ? summary.open_lots.reduce((acc, l) => acc + (l.offers_count || 0), 0)
    : 0;
  const stat2Val = isBuyer
    ? (summary?.orders_by_status?.confirmed ?? 0) + (summary?.orders_by_status?.delivered ?? 0)
    : farmerOffersSum;
  const stat2Label = isBuyer
    ? (lang === 'bn' ? 'সক্রিয় অর্ডার' : 'Active Orders')
    : t.openOffers;

  const stat3Val = isBuyer
    ? (summary?.reliability?.score != null ? `${summary.reliability.score}%` : (lang === 'bn' ? 'নতুন' : 'New'))
    : (summary?.alerts_count ?? 0);
  const stat3Label = isBuyer
    ? (lang === 'bn' ? 'বিশ্বস্ততা' : 'Trust Score')
    : (lang === 'bn' ? 'দাম সতর্কতা' : 'Price Alerts');

  const isTablet = width >= 680;
  const gridCardWidth = isTablet ? '31.8%' : '48%';

  const quickActions = [
    {
      id: 'decision',
      title: t.netProfitAI,
      subtitle: lang === 'bn' ? 'বেচবেন না অপেক্ষা করবেন?' : 'Sell now vs Wait analysis',
      icon: 'calculator-outline',
      colors: ['#10B981', '#0EA5E9'],
      badge: lang === 'bn' ? 'প্রধান ইঞ্জিন' : 'Core AI',
    },
    {
      id: 'grading',
      title: t.photoGrade,
      subtitle: lang === 'bn' ? 'ছবি তুলে মান ও QR পাসপোর্ট' : 'Camera grading & QR passport',
      icon: 'camera-outline',
      colors: ['#059669', '#10B981'],
      badge: lang === 'bn' ? 'গ্রেড A/B/C' : 'Vision AI',
    },
    {
      id: 'market',
      title: t.marketForecast,
      subtitle: lang === 'bn' ? '৭ ও ১৪ দিনের দামের পূর্বাভাস' : '7/14-Day Price Forecast',
      icon: 'trending-up-outline',
      colors: ['#2563EB', '#38BDF8'],
      badge: lang === 'bn' ? 'পূর্বাভাস' : 'Forecast',
    },
    {
      id: 'pooling',
      title: t.supplyPool,
      subtitle: lang === 'bn' ? 'একাধিক কৃষকের যৌথ সাপ্লাই' : 'Bulk orders fulfillment',
      icon: 'people-outline',
      colors: ['#0284C7', '#0EA5E9'],
      badge: lang === 'bn' ? 'সমবায়' : 'Cooperative',
    },
    {
      id: 'assistant',
      title: t.aiAssistant,
      subtitle: lang === 'bn' ? 'বাংলা ও Banglish এ প্রশ্ন করুন' : 'Bengali & Banglish AI',
      icon: 'chatbubble-ellipses-outline',
      colors: ['#8B5CF6', '#EC4899'],
      badge: lang === 'bn' ? 'সহকারী' : 'Gemini AI',
    },
    {
      id: 'orders',
      title: t.myOrders,
      subtitle: lang === 'bn' ? 'ডেলিভারি ও কোয়ালিটি প্রমাণ' : 'Tracking & Dispute Evidence',
      icon: 'receipt-outline',
      colors: ['#D97706', '#F59E0B'],
      badge: lang === 'bn' ? 'ট্র্যাকিং' : 'Orders',
    },
    {
      id: 'hardware',
      title: lang === 'bn' ? 'স্টোরেজ ডিভাইস' : 'Storage Sensor',
      subtitle: lang === 'bn' ? 'তাপমাত্রা, ক্যালিব্রেশন ও সতর্কতা' : 'Live sensor & freshness',
      icon: 'hardware-chip-outline',
      colors: ['#0EA5E9', '#10B981'],
      badge: lang === 'bn' ? 'ESP32' : 'IoT Live',
    },
  ];

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: 32 }]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={fetchDashboardData} tintColor={COLORS.cyan} />
      }
    >
      {/* Welcome Banner */}
      <LinearGradient colors={COLORS.gradientHero} style={styles.heroCard}>
        <View style={styles.heroTop}>
          <View style={{ flex: 1, marginRight: 8 }}>
            <Text style={styles.welcomeText} numberOfLines={1}>
              {t.welcome}, {displayName}
            </Text>
            <Text style={styles.districtText}>
              📍 {displayDistrict}, Bangladesh
              {weather?.temperature_c != null ? `  •  🌤️ ${Math.round(weather.temperature_c)}°C` : ''}
            </Text>
          </View>
          <Badge
            label={isBuyer ? t.buyer : t.farmer}
            variant={isBuyer ? 'purple' : 'green'}
          />
        </View>

        {/* Real Stats Row */}
        <View style={styles.statsRow}>
          <View style={styles.statBox}>
            <Text style={styles.statNum}>{stat1Val}</Text>
            <Text style={styles.statLabel} numberOfLines={1}>{stat1Label}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statBox}>
            <Text style={styles.statNum}>{stat2Val}</Text>
            <Text style={styles.statLabel} numberOfLines={1}>{stat2Label}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statBox}>
            <Text style={[styles.statNum, { color: COLORS.neonGreen }]}>{stat3Val}</Text>
            <Text style={styles.statLabel} numberOfLines={1}>{stat3Label}</Text>
          </View>
        </View>

        {/* Quick Post Button */}
        {user?.role !== 'admin' && (
          <TouchableOpacity
            style={styles.quickPostBtn}
            onPress={() => setModalVisible(true)}
            activeOpacity={0.85}
          >
            <Ionicons name="add-circle" size={18} color="#06121E" />
            <Text style={styles.quickPostText}>
              {isBuyer
                ? (lang === 'bn' ? 'নতুন পাইকারি চাহিদা পোস্ট করুন' : 'Post New Bulk Demand')
                : (lang === 'bn' ? 'বিক্রির জন্য ফসলের লট যুক্ত করুন' : 'List Harvest Lot for Sale')}
            </Text>
          </TouchableOpacity>
        )}
      </LinearGradient>

      {/* Section: Quick Actions */}
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>{t.quickActions}</Text>
        <Text style={styles.sectionSub}>
          {lang === 'bn' ? 'কৃষকের সব সমাধান এক স্ক্রিনে' : 'All tools at your fingertips'}
        </Text>
      </View>

      <View style={styles.grid}>
        {quickActions.map((action) => (
          <TouchableOpacity
            key={action.id}
            activeOpacity={0.8}
            onPress={() => onNavigate(action.id)}
            style={[styles.gridItem, { width: gridCardWidth }]}
          >
            <LinearGradient
              colors={['rgba(255, 255, 255, 0.05)', 'rgba(255, 255, 255, 0.01)']}
              style={styles.actionCard}
            >
              <View style={styles.actionTop}>
                <LinearGradient colors={action.colors} style={styles.iconCircle}>
                  <Ionicons name={action.icon} size={20} color="#070B14" />
                </LinearGradient>
                <Badge label={action.badge} variant="cyan" style={styles.miniBadge} />
              </View>
              <Text style={styles.actionTitle} numberOfLines={1} ellipsizeMode="tail">{action.title}</Text>
              <Text style={styles.actionSub} numberOfLines={2} ellipsizeMode="tail">
                {action.subtitle}
              </Text>
            </LinearGradient>
          </TouchableOpacity>
        ))}
      </View>

      {/* Section: Today's Market Price Ticker */}
      <View style={styles.sectionHeader}>
        <View style={styles.titleRow}>
          <Text style={styles.sectionTitle}>{t.todayPrices}</Text>
          <TouchableOpacity onPress={() => onNavigate('market')}>
            <Text style={styles.viewAllText}>{t.viewAll} →</Text>
          </TouchableOpacity>
        </View>
      </View>

      <Card glow>
        {todayPrices.length === 0 ? (
          <View style={styles.placeholderRow}>
            <Ionicons name="stats-chart-outline" size={20} color={COLORS.cyan} />
            <Text style={styles.placeholderText}>
              {loading
                ? (lang === 'bn' ? 'বাজার দর লোড হচ্ছে...' : 'Loading market prices...')
                : (lang === 'bn' ? 'রিফ্রেশ করতে নিচে টানুন' : 'Pull down to refresh market prices')}
            </Text>
          </View>
        ) : (
          todayPrices.map((p, idx) => {
            const priceVal = Number(p.price_bdt_kg ?? p.price ?? 0).toFixed(1);
            const changeVal = Number(p.change_1d_pct ?? p.change_pct ?? 0);
            const marketText = p.market || 'Dhaka';

            return (
              <View
                key={`${p.crop}-${idx}`}
                style={[
                  styles.priceRow,
                  idx < todayPrices.length - 1 && styles.priceRowBorder,
                ]}
              >
                <View>
                  <Text style={styles.cropName}>{(p.crop || 'crop').toUpperCase()}</Text>
                  <Text style={styles.marketName}>{marketText}</Text>
                </View>
                <View style={styles.priceCol}>
                  <Text style={styles.priceNum}>৳{priceVal} / kg</Text>
                  <Text
                    style={[
                      styles.priceChange,
                      { color: changeVal >= 0 ? COLORS.neonGreen : COLORS.dangerRed },
                    ]}
                  >
                    {changeVal >= 0 ? `▲ +${changeVal}%` : `▼ ${changeVal}%`}
                  </Text>
                </View>
              </View>
            );
          })
        )}
      </Card>

      {/* Quick Post Lot / Demand Modal */}
      <Modal visible={modalVisible} transparent animationType="slide" onRequestClose={() => setModalVisible(false)}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={[styles.modalSheet, { paddingBottom: Math.max(insets.bottom, 20) + 8, maxHeight: '88%' }]}>
            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                {isBuyer
                  ? (lang === 'bn' ? 'নতুন চাহিদা তৈরি করুন' : 'Create Bulk Demand')
                  : (lang === 'bn' ? 'ফসলের লট যুক্ত করুন' : 'List Harvest Lot')}
              </Text>
              <TouchableOpacity onPress={() => setModalVisible(false)}>
                <Ionicons name="close" size={24} color={COLORS.textSecondary} />
              </TouchableOpacity>
            </View>

            <Text style={styles.modalLabel}>{t.crop}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 14 }}>
              {CROPS.map((c) => (
                <TouchableOpacity
                  key={c}
                  onPress={() => setFormCrop(c)}
                  style={[styles.mChip, formCrop === c && styles.mChipActive]}
                >
                  <Text style={[styles.mChipText, formCrop === c && styles.mChipTextActive]}>
                    {c.toUpperCase()}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>

            <View style={{ flexDirection: 'row', gap: 12, marginBottom: 14 }}>
              <View style={{ flex: 1 }}>
                <Text style={styles.modalLabel}>{t.quantity}</Text>
                <TextInput
                  style={styles.modalInput}
                  keyboardType="numeric"
                  value={formQty}
                  onChangeText={setFormQty}
                  placeholder="500"
                  placeholderTextColor={COLORS.textMuted}
                />
              </View>
              {isBuyer && (
                <View style={{ flex: 1 }}>
                  <Text style={styles.modalLabel}>{lang === 'bn' ? 'দর (৳/কেজি)' : 'Offer Price (৳/kg)'}</Text>
                  <TextInput
                    style={styles.modalInput}
                    keyboardType="numeric"
                    value={formPrice}
                    onChangeText={setFormPrice}
                    placeholder="85"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
              )}
            </View>

            <Text style={styles.modalLabel}>{t.grade}</Text>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 18 }}>
              {GRADES.map((g) => (
                <TouchableOpacity
                  key={g}
                  onPress={() => setFormGrade(g)}
                  style={[styles.gradePill, formGrade === g && styles.gradePillActive]}
                >
                  <Text style={[styles.mChipText, formGrade === g && styles.mChipTextActive]}>
                    Grade {g}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <GradientButton
              title={isBuyer ? (lang === 'bn' ? 'চাহিদা প্রকাশ করুন' : 'Publish Demand') : (lang === 'bn' ? 'লট যুক্ত করুন' : 'Publish Lot')}
              onPress={handleQuickPost}
              loading={submitting}
            />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bgDark,
  },
  content: {
    padding: 16,
  },
  heroCard: {
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: COLORS.borderGlow,
    marginBottom: 20,
  },
  heroTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 18,
  },
  welcomeText: {
    fontSize: 19,
    fontWeight: '800',
    color: COLORS.textPrimary,
  },
  districtText: {
    fontSize: 12.5,
    color: COLORS.textSecondary,
    marginTop: 4,
  },
  statsRow: {
    flexDirection: 'row',
    backgroundColor: 'rgba(7, 11, 20, 0.55)',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  statBox: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 4,
    alignItems: 'center',
  },
  statNum: {
    fontSize: 18,
    fontWeight: '800',
    color: COLORS.cyan,
  },
  statLabel: {
    fontSize: 11,
    color: COLORS.textMuted,
    marginTop: 2,
    textAlign: 'center',
  },
  statDivider: {
    width: 1,
    backgroundColor: COLORS.borderLight,
  },
  quickPostBtn: {
    marginTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#C8F169',
    borderRadius: 12,
    paddingVertical: 11,
    paddingHorizontal: 14,
  },
  quickPostText: {
    color: '#06121E',
    fontSize: 13.5,
    fontWeight: '700',
  },
  sectionHeader: {
    marginBottom: 10,
  },
  titleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: COLORS.textPrimary,
  },
  sectionSub: {
    fontSize: 12,
    color: COLORS.textMuted,
    marginTop: 2,
  },
  viewAllText: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.cyan,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 20,
  },
  gridItem: {
    marginBottom: 2,
  },
  actionCard: {
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    minHeight: 128,
    justifyContent: 'space-between',
  },
  actionTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    maxWidth: '62%',
  },
  actionTitle: {
    fontSize: 13.5,
    fontWeight: '700',
    color: COLORS.textPrimary,
    marginBottom: 4,
  },
  actionSub: {
    fontSize: 11,
    color: COLORS.textMuted,
    lineHeight: 15,
  },
  placeholderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 14,
  },
  placeholderText: {
    color: COLORS.textMuted,
    fontSize: 13,
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 11,
  },
  priceRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderLight,
  },
  cropName: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  marketName: {
    fontSize: 11.5,
    color: COLORS.textMuted,
    marginTop: 2,
  },
  priceCol: {
    alignItems: 'flex-end',
  },
  priceNum: {
    fontSize: 14.5,
    fontWeight: '800',
    color: COLORS.textPrimary,
  },
  priceChange: {
    fontSize: 11.5,
    fontWeight: '700',
    marginTop: 2,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: COLORS.bgCardSolid,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 20,
    borderTopWidth: 1,
    borderColor: COLORS.borderGlow,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: COLORS.textPrimary,
  },
  modalLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.textSecondary,
    marginBottom: 6,
  },
  modalInput: {
    backgroundColor: COLORS.bgInput,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.textPrimary,
    fontSize: 14,
  },
  mChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255,255,255,0.04)',
    marginRight: 8,
  },
  mChipActive: {
    backgroundColor: '#10B981',
    borderColor: '#10B981',
  },
  mChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: COLORS.textSecondary,
  },
  mChipTextActive: {
    color: '#06121E',
    fontWeight: '700',
  },
  gradePill: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  gradePillActive: {
    backgroundColor: '#10B981',
    borderColor: '#10B981',
  },
});
