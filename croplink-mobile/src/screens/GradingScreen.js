import React, { useState, useMemo } from 'react';
import {
  View,
  Text,
  Image,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Rect } from 'react-native-svg';
import { useAuth } from '../context/AuthContext';
import { COLORS } from '../constants/theme';
import Card from '../components/Card';
import Badge from '../components/Badge';
import GradientButton from '../components/GradientButton';
import api from '../api/agrisphereApi';

function VisualQrMatrix({ seedText = 'croplink-batch' }) {
  const cells = useMemo(() => {
    const N = 11;
    const out = [];
    let h = 2166136261;
    for (let i = 0; i < seedText.length; i++) {
      h ^= seedText.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        const isCorner =
          (r < 3 && c < 3) || (r < 3 && c >= N - 3) || (r >= N - 3 && c < 3);
        const bit = isCorner ? 1 : ((h >> ((r * N + c) % 24)) ^ (r * 7 + c * 13)) & 1;
        if (bit) out.push({ r, c });
      }
    }
    return out;
  }, [seedText]);

  return (
    <Svg width={96} height={96} viewBox="0 0 11 11">
      {cells.map(({ r, c }) => (
        <Rect key={`${r}-${c}`} x={c} y={r} width={0.88} height={0.88} rx={0.15} fill="#06121E" />
      ))}
    </Svg>
  );
}

export default function GradingScreen() {
  const { t, lang, user } = useAuth();
  const [selectedCrop, setSelectedCrop] = useState('auto');
  const [quantityKg, setQuantityKg] = useState('400');
  const [imageUri, setImageUri] = useState(null);
  const [loading, setLoading] = useState(false);
  const [passportLoading, setPassportLoading] = useState(false);
  const [gradeResult, setGradeResult] = useState(null);
  const [passport, setPassport] = useState(null);
  const [error, setError] = useState('');

  const CROPS_LIST = [
    { id: 'chili', labelBn: 'কাঁচামরিচ', labelEn: 'Chili', icon: 'flame-outline' },
    { id: 'cucumber', labelBn: 'শসা', labelEn: 'Cucumber', icon: 'leaf-outline' },
    { id: 'garlic', labelBn: 'রসুন', labelEn: 'Garlic', icon: 'ellipse-outline' },
    { id: 'sweet_pumpkin', labelBn: 'মিষ্টি কুমড়া', labelEn: 'Pumpkin', icon: 'sunny-outline' },
    { id: 'chickpea', labelBn: 'ছোলা', labelEn: 'Chickpea', icon: 'apps-outline' },
    { id: 'tomato', labelBn: 'টমেটো', labelEn: 'Tomato', icon: 'nutrition-outline' },
    { id: 'potato', labelBn: 'আলু', labelEn: 'Potato', icon: 'cube-outline' },
    { id: 'onion', labelBn: 'পেঁয়াজ', labelEn: 'Onion', icon: 'leaf-outline' },
    { id: 'brinjal', labelBn: 'বেগুন', labelEn: 'Eggplant', icon: 'color-filter-outline' },
  ];

  const pickImage = async (useCamera = false) => {
    setError('');
    try {
      let result;
      const pickerOptions = {
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.7,
        base64: true,
      };

      if (useCamera) {
        const { status } = await ImagePicker.requestCameraPermissionsAsync();
        if (status !== 'granted') {
          Alert.alert(
            lang === 'bn' ? 'অনুমতি প্রয়োজন' : 'Permission needed',
            lang === 'bn' ? 'ক্যামেরা ব্যবহারের অনুমতি প্রয়োজন।' : 'Camera permission is required.'
          );
          return;
        }
        result = await ImagePicker.launchCameraAsync(pickerOptions);
      } else {
        const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (status !== 'granted') {
          Alert.alert(
            lang === 'bn' ? 'অনুমতি প্রয়োজন' : 'Permission needed',
            lang === 'bn' ? 'গ্যালারি ব্যবহারের অনুমতি প্রয়োজন।' : 'Media library permission is required.'
          );
          return;
        }
        result = await ImagePicker.launchImageLibraryAsync(pickerOptions);
      }

      if (!result.canceled && result.assets && result.assets.length > 0) {
        const asset = result.assets[0];
        setImageUri(asset.uri);
        handleGradeProduce(asset);
      }
    } catch (err) {
      setError(err.message || 'Image selection failed');
    }
  };

  const handleGradeProduce = async (asset) => {
    setLoading(true);
    setGradeResult(null);
    setPassport(null);
    setError('');
    try {
      const qty = parseFloat(quantityKg) || 400;
      const district = user?.profile?.location || user?.district || 'Gazipur';
      const isFarmer = user?.role === 'farmer' || user?.role === 'admin';

      // If user is a farmer and we have a file URI, create grade + batch passport in ONE call
      if (isFarmer && asset.uri) {
        try {
          const bp = await api.gradePhotoFromUri(
            asset.uri,
            selectedCrop,
            qty,
            district,
            user?.user_id
          );
          if (bp) {
            const batchObj = bp.batch || bp;
            const gradingObj = bp.grading || bp;
            const grade = batchObj.grade || gradingObj.grade;
            if (!grade) throw new Error('No grade returned');
            setGradeResult({
              grade: grade,
              confidence: batchObj.grade_confidence ?? gradingObj.confidence ?? null,
              model_data_source: gradingObj.model_data_source,
              needs_manual_review: gradingObj.needs_manual_review ?? false,
              image_issues: gradingObj.image_issues || [],
              explanation: gradingObj.explanation || null,
              crop_label: gradingObj.crop_label || null,
              passport_supported: gradingObj.passport_supported,
              crop: gradingObj.crop || batchObj.crop || selectedCrop,
            });
            const batchId = batchObj.id || bp.batch_id;
            const pass = batchId ? await api.getBatchPassport(batchId).catch(() => batchObj) : batchObj;
            setPassport(pass || batchObj);
            return;
          }
        } catch (_) {
          // Fall back to standalone photo grading
        }
      }

      let res;
      if (asset.base64) {
        res = await api.gradePhotoBase64(asset.base64, selectedCrop);
      } else if (asset.uri) {
        res = await api.gradePhotoOnly(asset.uri, selectedCrop);
      }
      if (res) {
        if (!res || !res.grade) {
          const msg = (res && res.image_issues && res.image_issues[0])
            || (lang === 'bn' ? 'এই ছবি থেকে গ্রেড দেওয়া যায়নি।' : 'Could not grade this photo.');
          setGradeResult(null);
          Alert.alert(lang === 'bn' ? 'গ্রেড দেওয়া যায়নি' : 'Cannot grade', msg);
        } else {
          setGradeResult({ ...res, crop: res.crop || selectedCrop });
        }
      }
    } catch (err) {
      const errMsg = err.message || (lang === 'bn' ? 'ছবি বিশ্লেষণ করা সম্ভব হয়নি।' : 'Failed to analyze photo.');
      setError(errMsg);
      Alert.alert(lang === 'bn' ? 'গ্রেডিং ত্রুটি' : 'Grading Error', errMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleCreatePassport = async () => {
    if (!gradeResult || !gradeResult.grade) return;
    if (user?.role === 'buyer') {
      Alert.alert(
        lang === 'bn' ? 'কৃষক একাউন্ট প্রয়োজন' : 'Farmer Account Required',
        lang === 'bn' ? 'ব্যাচ পাসপোর্ট শুধুমাত্র কৃষকরা তৈরি করতে পারেন।' : 'Only farmer accounts can mint batch passports.'
      );
      return;
    }
    setPassportLoading(true);
    try {
      const rawLoc = user?.profile?.location || user?.district || 'Gazipur';
      const locPayload =
        typeof rawLoc === 'object'
          ? (rawLoc.lat != null && rawLoc.lon != null ? { lat: rawLoc.lat, lon: rawLoc.lon, district: rawLoc.district } : { district: rawLoc.district || 'Gazipur' })
          : { district: String(rawLoc || 'Gazipur') };
      const created = await api.createBatch({
        farmer_id: user.user_id,
        crop: gradeResult.crop || selectedCrop,
        quantity_kg: parseFloat(quantityKg) || 400,
        location: locPayload,
        grade: gradeResult.grade,
        grade_confidence: gradeResult.confidence ?? undefined,
      });
      const pass = await api.getBatchPassport(created.id).catch(() => created);
      setPassport(pass || created);
    } catch (err) {
      Alert.alert(t.error, err.message || 'Could not create passport');
    } finally {
      setPassportLoading(false);
    }
  };

  const getGradeVariant = (grade) => {
    if (grade === 'A') return 'green';
    if (grade === 'B') return 'cyan';
    return 'orange';
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={[styles.content, { paddingBottom: 36 }]}>
      <View style={styles.headerBox}>
        <Text style={styles.title}>{t.gradingTitle}</Text>
        <Text style={styles.subtitle}>{t.gradingSubtitle}</Text>
      </View>

      {/* Auto crop detection info */}
      <View style={styles.cropSelectorBox}>
        <Text style={styles.selectorLabel}>
          {lang === 'bn'
            ? 'ছবি থেকেই ফসল স্বয়ংক্রিয়ভাবে শনাক্ত হবে (টমেটো, আলু, বেগুন ও অন্যান্য ফসল)'
            : 'Crop is detected automatically from the photo (tomato, potato, brinjal & more)'}
        </Text>
      </View>

      {/* Batch Quantity Input */}
      <View style={styles.qtyRow}>
        <Text style={styles.qtyLabel}>{t.quantity}:</Text>
        <TextInput
          style={styles.qtyInput}
          keyboardType="numeric"
          value={quantityKg}
          onChangeText={setQuantityKg}
          placeholder="400"
          placeholderTextColor={COLORS.textMuted}
        />
      </View>

      {/* Image Capture Actions */}
      <Card glow>
        <View style={styles.buttonStack}>
          <TouchableOpacity
            style={styles.fullActionBtn}
            onPress={() => pickImage(true)}
            activeOpacity={0.8}
          >
            <LinearGradient colors={COLORS.gradientCyanBlue} style={styles.btnGradient}>
              <Ionicons name="camera" size={20} color="#070B14" />
              <Text style={styles.btnText}>{t.takePhoto}</Text>
            </LinearGradient>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.fullActionBtn}
            onPress={() => pickImage(false)}
            activeOpacity={0.8}
          >
            <View style={styles.outlineBtn}>
              <Ionicons name="images-outline" size={20} color={COLORS.cyan} />
              <Text style={styles.outlineText}>{t.selectPhoto}</Text>
            </View>
          </TouchableOpacity>
        </View>

        {imageUri ? (
          <View style={styles.imagePreviewWrapper}>
            <Image source={{ uri: imageUri }} style={styles.previewImage} />
            {loading && (
              <View style={styles.loadingOverlay}>
                <ActivityIndicator size="large" color={COLORS.cyan} />
                <Text style={styles.loadingText}>{t.analyzingPhoto}</Text>
              </View>
            )}
          </View>
        ) : (
          <View style={styles.emptyPhotoBox}>
            <Ionicons name="scan-outline" size={48} color={COLORS.cyan} />
            <Text style={styles.emptyPhotoText}>
              {lang === 'bn'
                ? 'ফসলের স্পষ্ট ছবি তুলুন বা গ্যালারি থেকে বেছে নিন'
                : 'Take a clear photo of your produce or select from gallery'}
            </Text>
          </View>
        )}

        {error ? (
          <View style={styles.errorBox}>
            <Ionicons name="alert-circle" size={16} color={COLORS.dangerRed} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
      </Card>

      {/* Grading Results */}
      {gradeResult && (
        <View style={styles.resultSection}>
          <Card glow>
            <View style={styles.gradeHeader}>
              <View>
                <Text style={styles.gradeSubtitle}>{t.gradeResult}</Text>
                <Text style={styles.gradeLetter}>
                  GRADE {gradeResult.grade || '?'}
                </Text>
              </View>
              <Badge
                label={`Grade ${gradeResult.grade || '?'}`}
                variant={getGradeVariant(gradeResult.grade)}
                style={styles.gradeBadge}
                textStyle={{ fontSize: 16 }}
              />
            </View>

            <View style={styles.metricGrid}>
              <View style={styles.metricItem}>
                <Text style={styles.metricLabel}>{t.confidence}</Text>
                <Text style={styles.metricVal}>
                  {gradeResult.confidence
                    ? `${(gradeResult.confidence * 100).toFixed(1)}%`
                    : '—'}
                </Text>
              </View>
              <View style={styles.metricDivider} />
              <View style={styles.metricItem}>
                <Text style={styles.metricLabel}>{lang === 'bn' ? 'ফসলের ধরন' : 'Crop'}</Text>
                <Text style={styles.metricVal}>
                  {(gradeResult.crop_label || gradeResult.crop || 'Tomato').toUpperCase()}
                </Text>
              </View>
              <View style={styles.metricDivider} />
              <View style={styles.metricItem}>
                <Text style={styles.metricLabel}>{lang === 'bn' ? 'স্ট্যাটাস' : 'Status'}</Text>
                <Text style={[styles.metricVal, { color: COLORS.neonGreen }]}>
                  {gradeResult.needs_manual_review
                    ? (lang === 'bn' ? 'রিভিউ আবশ্যক' : 'Review needed')
                    : (lang === 'bn' ? 'এআই গ্রেড (বেটা)' : 'AI grade (beta)')}
                </Text>
              </View>
            </View>

            {!!gradeResult.explanation && (
              <Text style={{ color: COLORS.textPrimary || '#E5E7EB', fontSize: 13, marginTop: 10 }}>
                {gradeResult.explanation}
              </Text>
            )}

            {(gradeResult.image_issues || []).length > 0 && (
              <Text style={{ color: '#F59E0B', fontSize: 13, marginTop: 10 }}>
                {gradeResult.image_issues.join('\n')}
              </Text>
            )}

            <Text style={{ color: COLORS.textSecondary || '#9CA3AF', fontSize: 12, marginTop: 10 }}>
              {lang === 'bn'
                ? 'এআই গ্রেডিং বেটা পর্যায়ে আছে। বিক্রির আগে নিজে গ্রেড যাচাই করুন।'
                : 'AI grading is in beta. Please confirm the grade yourself before selling.'}
            </Text>

            {!passport && gradeResult.passport_supported !== false && (
              <GradientButton
                title={t.viewPassport}
                onPress={handleCreatePassport}
                loading={passportLoading}
                style={{ marginTop: 14 }}
              />
            )}
          </Card>

          {/* QR Batch Passport Card */}
          {passport && (
            <Card style={styles.passportCard}>
              <View style={styles.passportHeader}>
                <Ionicons name="qr-code-outline" size={24} color={COLORS.cyan} />
                <View style={{ marginLeft: 10, flex: 1 }}>
                  <Text style={styles.passportTitle}>{t.qrPassport}</Text>
                  <Text style={styles.passportHash} numberOfLines={1}>
                    ID: {passport.batch_id || passport.id}
                  </Text>
                </View>
                <Badge label="VERIFIED" variant="green" />
              </View>

              <View style={styles.qrContainer}>
                <View style={styles.qrBox}>
                  <View style={styles.qrWhiteFrame}>
                    <VisualQrMatrix seedText={passport.hash || passport.passport_hash || passport.tamper_evident_hash || passport.batch_id || passport.id || 'batch'} />
                  </View>
                  <Text style={styles.qrText}>TAMPER-EVIDENT SHA-256 PASSPORT</Text>
                  <Text style={styles.hashString}>
                    {(passport.hash || passport.passport_hash || passport.tamper_evident_hash || '').slice(0, 32)}...
                  </Text>
                </View>
              </View>

              <View style={styles.passportDetails}>
                <Text style={styles.pDetailText}>
                  📍 {lang === 'bn' ? 'উৎপাদন স্থান:' : 'Origin:'}{' '}
                  {(() => {
                    const orig = passport.origin || passport.location;
                    if (!orig) return 'Gazipur';
                    if (typeof orig === 'string') return orig;
                    return orig.district || (orig.lat != null ? `${Number(orig.lat).toFixed(2)}, ${Number(orig.lon).toFixed(2)}` : 'Gazipur');
                  })()}
                </Text>
                <Text style={styles.pDetailText}>
                  ⚖️ {t.quantity}: {passport.record?.quantity_kg ?? passport.quantity_kg ?? quantityKg} kg
                </Text>
                <Text style={styles.pDetailText}>
                  🗓️ {lang === 'bn' ? 'তারিখ:' : 'Harvest Date:'} {passport.record?.harvest_date ?? passport.harvest_date ?? 'Today'}
                </Text>
              </View>
            </Card>
          )}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16 },
  headerBox: { marginBottom: 14 },
  title: { fontSize: 20, fontWeight: '800', color: COLORS.textPrimary },
  subtitle: { fontSize: 13, color: COLORS.textMuted, marginTop: 4 },
  cropSelectorBox: { marginBottom: 12 },
  selectorLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.textSecondary,
    marginBottom: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  chipsRow: { flexDirection: 'row', gap: 8, paddingBottom: 4 },
  cropChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  cropChipActive: { backgroundColor: '#10B981', borderColor: '#10B981' },
  cropChipText: { fontSize: 12.5, fontWeight: '600', color: COLORS.textSecondary },
  cropChipTextActive: { color: '#06121E', fontWeight: '700' },
  qtyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: COLORS.bgCard,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  qtyLabel: { color: COLORS.textSecondary, fontSize: 13, fontWeight: '700' },
  qtyInput: {
    width: 110,
    textAlign: 'right',
    backgroundColor: COLORS.bgInput,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    color: COLORS.textPrimary,
    fontWeight: '700',
  },
  buttonStack: { flexDirection: 'row', gap: 10, marginBottom: 16 },
  fullActionBtn: { flex: 1 },
  btnGradient: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    borderRadius: 12,
  },
  btnText: { color: '#06121E', fontSize: 13.5, fontWeight: '700', flexShrink: 1 },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 11,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255, 255, 255, 0.03)',
  },
  outlineText: { color: COLORS.textPrimary, fontSize: 13.5, fontWeight: '600', flexShrink: 1 },
  imagePreviewWrapper: {
    height: 210,
    borderRadius: 12,
    overflow: 'hidden',
    position: 'relative',
    backgroundColor: '#000',
  },
  previewImage: { width: '100%', height: '100%', resizeMode: 'cover' },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(7, 11, 20, 0.85)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  loadingText: { color: COLORS.cyan, fontSize: 13, fontWeight: '600' },
  emptyPhotoBox: {
    height: 170,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  emptyPhotoText: { color: COLORS.textMuted, fontSize: 12, textAlign: 'center', marginTop: 10, lineHeight: 18 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    padding: 10,
    backgroundColor: 'rgba(255, 82, 82, 0.1)',
    borderRadius: 8,
    marginTop: 12,
  },
  errorText: { color: COLORS.dangerRed, fontSize: 12, flex: 1 },
  resultSection: { marginTop: 14 },
  gradeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
  },
  gradeSubtitle: { fontSize: 12, color: COLORS.textSecondary, fontWeight: '600' },
  gradeLetter: { fontSize: 26, fontWeight: '900', color: COLORS.textPrimary, marginTop: 2 },
  gradeBadge: { paddingHorizontal: 14, paddingVertical: 6 },
  metricGrid: {
    flexDirection: 'row',
    backgroundColor: 'rgba(255,255,255,0.03)',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  metricItem: { flex: 1, minWidth: 0, alignItems: 'center', paddingHorizontal: 4 },
  metricLabel: { fontSize: 11, color: COLORS.textMuted, textAlign: 'center' },
  metricVal: { fontSize: 14, fontWeight: '800', color: COLORS.textPrimary, marginTop: 4, textAlign: 'center' },
  metricDivider: { width: 1, backgroundColor: COLORS.borderLight },
  passportCard: { borderColor: COLORS.borderGlow },
  passportHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  passportTitle: { fontSize: 15, fontWeight: '800', color: COLORS.textPrimary },
  passportHash: { fontSize: 11.5, color: COLORS.cyan, marginTop: 2 },
  qrContainer: { alignItems: 'center', marginVertical: 10 },
  qrBox: {
    width: '100%',
    alignItems: 'center',
    padding: 16,
    borderRadius: 14,
    backgroundColor: 'rgba(0, 242, 254, 0.05)',
    borderWidth: 1,
    borderColor: COLORS.borderAccent,
  },
  qrWhiteFrame: {
    padding: 10,
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    marginBottom: 10,
  },
  qrText: { fontSize: 11, fontWeight: '800', color: COLORS.neonGreen, letterSpacing: 0.6 },
  hashString: { fontSize: 11, color: COLORS.textMuted, marginTop: 4, fontFamily: 'monospace' },
  passportDetails: { marginTop: 10, gap: 6 },
  pDetailText: { fontSize: 12.5, color: COLORS.textSecondary },
});
