import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Modal,
  RefreshControl,
  TextInput,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import { COLORS } from '../constants/theme';
import Card from '../components/Card';
import Badge from '../components/Badge';
import GradientButton from '../components/GradientButton';
import api from '../api/agrisphereApi';

export default function OrdersScreen() {
  const { t, lang, user } = useAuth();
  const insets = useSafeAreaInsets();
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  // Evidence Modal
  const [selectedEvidence, setSelectedEvidence] = useState(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [modalVisible, setModalVisible] = useState(false);
  const [evidenceError, setEvidenceError] = useState('');

  // Record Delivery Modal
  const [deliveryOrder, setDeliveryOrder] = useState(null);
  const [obsGrade, setObsGrade] = useState('A');
  const [obsWeight, setObsWeight] = useState('');
  const [obsDeduction, setObsDeduction] = useState('0');
  const [obsReason, setObsReason] = useState('');
  const [submittingDelivery, setSubmittingDelivery] = useState(false);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await api.getOrders();
      setOrders(Array.isArray(res) ? res : []);
    } catch (err) {
      setLoadError(err.message || (lang === 'bn' ? 'অর্ডার তালিকা লোড করা যায়নি।' : 'Failed to load orders.'));
      setOrders([]);
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    loadOrders();
    const timer = setInterval(loadOrders, 30000);
    return () => clearInterval(timer);
  }, [loadOrders]);

  const handleViewEvidence = async (orderId) => {
    setEvidenceLoading(true);
    setModalVisible(true);
    setSelectedEvidence(null);
    setEvidenceError('');
    try {
      const ev = await api.getDisputeEvidence(orderId);
      setSelectedEvidence(ev);
    } catch (err) {
      if (err.status === 404) {
        setEvidenceError(lang === 'bn' ? 'এখনো কোনো ডেলিভারি রেকর্ড করা হয়নি' : 'No delivery recorded yet');
      } else {
        setEvidenceError(err.message || (lang === 'bn' ? 'এভিডেন্স লোড করা যায়নি' : 'Failed to load evidence report'));
      }
    } finally {
      setEvidenceLoading(false);
    }
  };

  const openDeliveryModal = (order) => {
    setDeliveryOrder(order);
    setObsGrade(order.grade || 'A');
    setObsWeight(String(order.total_kg || ''));
    setObsDeduction('0');
    setObsReason('');
  };

  const handleRecordDelivery = async () => {
    if (!deliveryOrder) return;
    setSubmittingDelivery(true);
    try {
      await api.recordDelivery(deliveryOrder.id, {
        observed_grade: obsGrade,
        observed_weight_kg: parseFloat(obsWeight) || deliveryOrder.total_kg,
        proposed_deduction_pct: parseFloat(obsDeduction) || 0,
        reason: obsReason,
      });
      Alert.alert(t.success, lang === 'bn' ? 'ডেলিভারি রিপোর্ট জমা হয়েছে!' : 'Delivery recorded!');
      setDeliveryOrder(null);
      loadOrders();
    } catch (err) {
      Alert.alert(t.error, err.message || 'Failed to record delivery');
    } finally {
      setSubmittingDelivery(false);
    }
  };

  const handlePaymentAction = async (orderId, action) => {
    try {
      await api.payOrder(orderId, action);
      Alert.alert(t.success, lang === 'bn' ? `পেমেন্ট স্ট্যাটাস আপডেট হয়েছে (${action})` : `Payment updated (${action})`);
      loadOrders();
    } catch (err) {
      Alert.alert(t.error, err.message || 'Payment action failed');
    }
  };

  const getStatusBadge = (order) => {
    if (order.dispute_status === 'open_for_review') {
      return <Badge label={t.dispute} variant="orange" />;
    }
    switch (order.status) {
      case 'completed':
        return <Badge label={t.paid} variant="green" />;
      case 'delivered':
        return <Badge label={t.delivered} variant="cyan" />;
      case 'cancelled':
        return <Badge label={lang === 'bn' ? 'বাতিল' : 'Cancelled'} variant="red" />;
      default:
        return <Badge label={t.matched} variant="cyan" />;
    }
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: 36 }]}
      refreshControl={
        <RefreshControl refreshing={loading} onRefresh={loadOrders} tintColor={COLORS.cyan} />
      }
    >
      <View style={styles.headerBox}>
        <Text style={styles.title}>{t.ordersTitle}</Text>
        <Text style={styles.subtitle}>
          {lang === 'bn' ? 'চালানের স্থিতি ও বিরোধ নিষ্পত্তি এভিডেন্স' : 'Order tracking & side-by-side dispute evidence'}
        </Text>
      </View>

      {loadError ? (
        <View style={styles.errorBox}>
          <Ionicons name="alert-circle" size={16} color={COLORS.dangerRed} />
          <Text style={styles.errorText}>{loadError}</Text>
        </View>
      ) : null}

      {loading && orders.length === 0 ? (
        <ActivityIndicator size="large" color={COLORS.cyan} style={{ marginVertical: 30 }} />
      ) : orders.length === 0 ? (
        <Card>
          <View style={styles.emptyBox}>
            <Ionicons name="receipt-outline" size={44} color={COLORS.textMuted} />
            <Text style={styles.emptyTitle}>
              {lang === 'bn' ? 'এখনো কোনো অর্ডার নেই' : 'No orders yet'}
            </Text>
            <Text style={styles.emptySub}>
              {lang === 'bn'
                ? 'সাপ্লাই পুলিং ট্যাব থেকে কোনো চাহিদায় বরাদ্দ করলে এখানে অর্ডার দেখা যাবে।'
                : 'Orders created from Supply Pooling or buyer matching will appear here.'}
            </Text>
          </View>
        </Card>
      ) : (
        orders.map((order) => {
          const qty = order.total_kg ?? (order.allocations ? order.allocations.reduce((sum, a) => sum + (a.allocated_kg || 0), 0) : 0);
          const price = order.agreed_price ?? 0;
          const grade = order.grade ?? (order.allocations?.[0]?.grade) ?? '—';
          const formattedDate = order.created_at ? order.created_at.split('T')[0] : '—';
          const payStatus = order.payment?.status || 'pending';
          const isBuyerOwner = user?.role === 'admin' || (user?.role === 'buyer' && order.buyer_id === user?.user_id);

          return (
            <Card key={order.id} glow={order.dispute_status === 'open_for_review'}>
              <View style={styles.orderTop}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.orderIdText} numberOfLines={1}>{t.orderId} {order.id}</Text>
                  <Text style={styles.buyerNameText} numberOfLines={1}>Buyer: {order.buyer_id || 'Direct Wholesale'}</Text>
                  {order.allocations && order.allocations.length > 0 && (
                    <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                      {order.allocations.length} {lang === 'bn' ? 'কৃষকের বরাদ্দ' : 'farmer allocation(s)'} • Escrow: {payStatus}
                    </Text>
                  )}
                </View>
                {getStatusBadge(order)}
              </View>

              <View style={styles.orderSpecsRow}>
                <View style={styles.specBox}>
                  <Text style={styles.specLabel}>{t.crop}</Text>
                  <Text style={styles.specVal}>{(order.crop || 'crop').toUpperCase()}</Text>
                </View>
                <View style={styles.specBox}>
                  <Text style={styles.specLabel}>{t.quantity}</Text>
                  <Text style={styles.specVal}>{qty} kg</Text>
                </View>
                <View style={styles.specBox}>
                  <Text style={styles.specLabel}>{lang === 'bn' ? 'দর' : 'Rate'}</Text>
                  <Text style={[styles.specVal, { color: COLORS.cyan }]}>৳{price}/kg</Text>
                </View>
                <View style={styles.specBox}>
                  <Text style={styles.specLabel}>{t.grade}</Text>
                  <Text style={styles.specVal}>{grade}</Text>
                </View>
              </View>

              <View style={styles.orderBottom}>
                <Text style={styles.dateText}>📅 {formattedDate}</Text>
                <View style={styles.actionChips}>
                  {isBuyerOwner && order.status === 'confirmed' && (
                    <TouchableOpacity onPress={() => openDeliveryModal(order)} style={styles.actionPill}>
                      <Text style={styles.actionPillText}>{lang === 'bn' ? 'ডেলিভারি' : 'Delivery'}</Text>
                    </TouchableOpacity>
                  )}
                  {isBuyerOwner && payStatus === 'pending' && order.status !== 'cancelled' && (
                    <TouchableOpacity onPress={() => handlePaymentAction(order.id, 'fund')} style={styles.actionPill}>
                      <Text style={styles.actionPillText}>{lang === 'bn' ? 'এসক্রো জমা' : 'Fund'}</Text>
                    </TouchableOpacity>
                  )}
                  {isBuyerOwner && payStatus === 'funded' && (order.status === 'delivered' || order.status === 'confirmed') && (
                    <TouchableOpacity onPress={() => handlePaymentAction(order.id, 'release')} style={[styles.actionPill, { borderColor: COLORS.neonGreen }]}>
                      <Text style={[styles.actionPillText, { color: COLORS.neonGreen }]}>{lang === 'bn' ? 'রিলিজ' : 'Release'}</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity onPress={() => handleViewEvidence(order.id)} style={styles.evidenceBtn}>
                    <Ionicons name="document-text-outline" size={15} color={COLORS.cyan} />
                    <Text style={styles.evidenceBtnText} numberOfLines={1}>
                      {lang === 'bn' ? 'এভিডেন্স' : 'Evidence'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            </Card>
          );
        })
      )}

      {/* Evidence Modal */}
      <Modal visible={modalVisible} transparent animationType="slide" onRequestClose={() => setModalVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, { paddingBottom: Math.max(insets.bottom, 20) + 8 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>⚖️ {t.viewEvidence}</Text>
              <TouchableOpacity onPress={() => setModalVisible(false)} style={styles.closeBtn}>
                <Ionicons name="close" size={22} color={COLORS.textPrimary} />
              </TouchableOpacity>
            </View>

            {evidenceLoading ? (
              <ActivityIndicator size="large" color={COLORS.cyan} style={{ padding: 40 }} />
            ) : evidenceError ? (
              <View style={{ padding: 24, alignItems: 'center' }}>
                <Ionicons name="alert-circle-outline" size={40} color={COLORS.warningOrange} />
                <Text style={{ color: COLORS.textPrimary, fontSize: 14, textAlign: 'center', marginTop: 12 }}>
                  {evidenceError}
                </Text>
              </View>
            ) : selectedEvidence ? (
              <ScrollView>
                <Text style={styles.evSub}>
                  {lang === 'bn'
                    ? 'কৃষকের পূর্ব-বিক্রয় রেকর্ড বনাম বায়ারের ডেলিভারি পর্যবেক্ষণ'
                    : 'Pre-sale verified batch vs Delivery observation'}
                </Text>

                <View style={styles.compareRow}>
                  <View style={styles.compareCol}>
                    <Text style={styles.colTitle}>👨‍🌾 {lang === 'bn' ? 'পূর্ব-বিক্রয় রেকর্ড' : 'Pre-sale Record'}</Text>
                    <Text style={styles.evField}>
                      {t.grade}: <Text style={{ color: COLORS.neonGreen, fontWeight: '700' }}>{selectedEvidence.pre_sale?.grade || '—'}</Text>
                    </Text>
                    <Text style={styles.evField}>{t.quantity}: {selectedEvidence.pre_sale?.weight_kg ?? '—'} kg</Text>
                    <Text style={styles.evField}>{lang === 'bn' ? 'দর:' : 'Price:'} ৳{selectedEvidence.pre_sale?.agreed_price ?? '—'}</Text>
                    <Badge
                      label={selectedEvidence.pre_sale?.photo_recorded ? 'Photo Verified' : 'No Photo'}
                      variant={selectedEvidence.pre_sale?.photo_recorded ? 'green' : 'orange'}
                      style={{ marginTop: 8 }}
                    />
                  </View>

                  <View style={styles.compareCol}>
                    <Text style={styles.colTitle}>🏢 {lang === 'bn' ? 'ডেলিভারিতে পর্যবেক্ষণ' : 'At Delivery'}</Text>
                    <Text style={styles.evField}>
                      {t.grade}: <Text style={{ color: COLORS.warningOrange, fontWeight: '700' }}>{selectedEvidence.at_delivery?.grade || '—'}</Text>
                    </Text>
                    <Text style={styles.evField}>{t.quantity}: {selectedEvidence.at_delivery?.weight_kg ?? '—'} kg</Text>
                    <Text style={styles.evField}>{lang === 'bn' ? 'দাবীকৃত ছাড়:' : 'Deduction:'} {selectedEvidence.at_delivery?.proposed_deduction_pct ?? 0}%</Text>
                    {selectedEvidence.at_delivery?.reason ? (
                      <Text style={[styles.evField, { fontSize: 11, color: COLORS.textMuted, marginTop: 4 }]}>
                        {selectedEvidence.at_delivery.reason}
                      </Text>
                    ) : null}
                  </View>
                </View>

                {selectedEvidence.discrepancies && selectedEvidence.discrepancies.length > 0 && (
                  <Card glow style={{ marginTop: 14 }}>
                    <Text style={styles.aiRecTitle}>⚠️ {lang === 'bn' ? 'অসঙ্গতিসমূহ:' : 'Discrepancies:'}</Text>
                    {selectedEvidence.discrepancies.map((d, i) => (
                      <Text key={i} style={[styles.aiRecText, { color: COLORS.warningOrange, marginBottom: 4 }]}>• {d}</Text>
                    ))}
                  </Card>
                )}

                {selectedEvidence.statement ? (
                  <Card style={{ marginTop: 10, backgroundColor: 'rgba(0, 242, 254, 0.05)' }}>
                    <Text style={[styles.aiRecText, { fontStyle: 'italic', color: COLORS.cyan }]}>
                      {selectedEvidence.statement}
                    </Text>
                  </Card>
                ) : null}
              </ScrollView>
            ) : null}
          </View>
        </View>
      </Modal>

      {/* Record Delivery Modal */}
      <Modal visible={Boolean(deliveryOrder)} transparent animationType="slide" onRequestClose={() => setDeliveryOrder(null)}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={[styles.modalContent, { paddingBottom: Math.max(insets.bottom, 20) + 8 }]}>
            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>🚚 {t.recordDelivery}</Text>
              <TouchableOpacity onPress={() => setDeliveryOrder(null)} style={styles.closeBtn}>
                <Ionicons name="close" size={22} color={COLORS.textPrimary} />
              </TouchableOpacity>
            </View>

            <Text style={styles.fieldLabel}>{t.grade}</Text>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
              {['A', 'B', 'C'].map((g) => (
                <TouchableOpacity
                  key={g}
                  onPress={() => setObsGrade(g)}
                  style={[styles.gradeBtn, obsGrade === g && styles.gradeBtnActive]}
                >
                  <Text style={{ color: obsGrade === g ? '#06121E' : COLORS.textSecondary, fontWeight: '700' }}>
                    Grade {g}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.fieldLabel}>{t.quantity}</Text>
            <TextInput
              style={styles.modalInput}
              keyboardType="numeric"
              value={obsWeight}
              onChangeText={setObsWeight}
            />

            <Text style={styles.fieldLabel}>{lang === 'bn' ? 'দাবীকৃত ছাড় (%)' : 'Proposed Deduction (%)'}</Text>
            <TextInput
              style={styles.modalInput}
              keyboardType="numeric"
              value={obsDeduction}
              onChangeText={setObsDeduction}
            />

            <Text style={styles.fieldLabel}>{lang === 'bn' ? 'মন্তব্য (যদি থাকে)' : 'Notes / Reason'}</Text>
            <TextInput
              style={styles.modalInput}
              value={obsReason}
              onChangeText={setObsReason}
              placeholder="Optional"
              placeholderTextColor={COLORS.textMuted}
            />

            <GradientButton
              title={t.recordDelivery}
              onPress={handleRecordDelivery}
              loading={submittingDelivery}
              style={{ marginTop: 12 }}
            />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16 },
  headerBox: { marginBottom: 16 },
  title: { fontSize: 20, fontWeight: '800', color: COLORS.textPrimary },
  subtitle: { fontSize: 13, color: COLORS.textMuted, marginTop: 4 },
  emptyBox: { alignItems: 'center', paddingVertical: 24, paddingHorizontal: 12 },
  emptyTitle: { fontSize: 16, fontWeight: '800', color: COLORS.textPrimary, marginTop: 12 },
  emptySub: { fontSize: 12.5, color: COLORS.textMuted, textAlign: 'center', marginTop: 6, lineHeight: 18 },
  orderTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  orderIdText: { fontSize: 14, fontWeight: '800', color: COLORS.cyan },
  buyerNameText: { fontSize: 13, color: COLORS.textPrimary, fontWeight: '600', marginTop: 2 },
  orderSpecsRow: {
    flexDirection: 'row',
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    borderRadius: 10,
    paddingVertical: 10,
    marginBottom: 12,
  },
  specBox: { flex: 1, minWidth: 0, alignItems: 'center', paddingHorizontal: 2 },
  specLabel: { fontSize: 10, color: COLORS.textMuted, textTransform: 'uppercase' },
  specVal: { fontSize: 13, fontWeight: '700', color: COLORS.textPrimary, marginTop: 2 },
  orderBottom: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: COLORS.borderLight,
    paddingTop: 10,
  },
  dateText: { fontSize: 11, color: COLORS.textMuted },
  actionChips: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  actionPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.cyan,
    backgroundColor: 'rgba(14, 165, 233, 0.1)',
  },
  actionPillText: { fontSize: 11.5, color: COLORS.cyan, fontWeight: '700' },
  evidenceBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  evidenceBtnText: { fontSize: 12, color: COLORS.cyan, fontWeight: '700' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'flex-end' },
  modalContent: {
    backgroundColor: COLORS.bgCardSolid,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    maxHeight: '85%',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  modalTitle: { fontSize: 18, fontWeight: '800', color: COLORS.textPrimary },
  closeBtn: { padding: 4 },
  evSub: { fontSize: 12, color: COLORS.textMuted, marginBottom: 14 },
  compareRow: { flexDirection: 'row', gap: 10, marginBottom: 14 },
  compareCol: {
    flex: 1,
    minWidth: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  colTitle: { fontSize: 12, fontWeight: '700', color: COLORS.textPrimary, marginBottom: 8 },
  evField: { fontSize: 12, color: COLORS.textSecondary, marginBottom: 4 },
  aiRecTitle: { fontSize: 13, fontWeight: '700', color: COLORS.cyan, marginBottom: 6 },
  aiRecText: { fontSize: 12, color: COLORS.textPrimary, lineHeight: 18 },
  fieldLabel: { fontSize: 12, fontWeight: '700', color: COLORS.textSecondary, marginBottom: 6 },
  modalInput: {
    backgroundColor: COLORS.bgInput,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.textPrimary,
    marginBottom: 12,
  },
  gradeBtn: {
    flex: 1,
    paddingVertical: 9,
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  gradeBtnActive: { backgroundColor: '#10B981', borderColor: '#10B981' },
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
});
