import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Animated,
  TouchableOpacity,
  Alert,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import CropLinkLogo from './CropLinkLogo';
import { COLORS } from '../constants/theme';
import { LOCAL_SERVER_URL, RENDER_SERVER_URL } from '../api/agrisphereApi';

export default function SplashLoadingScreen({
  lang,
  bootStatus,
  serverUrl,
  onRetry,
  onSkip,
  onSwitchServer,
}) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const pulse = useRef(new Animated.Value(1)).current;
  const progress = useRef(new Animated.Value(0.15)).current;
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1.07, duration: 900, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1.0, duration: 900, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - start) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (bootStatus === 'ready') {
      Animated.timing(progress, { toValue: 1, duration: 350, useNativeDriver: false }).start();
    } else if (bootStatus === 'waking' || bootStatus === 'checking') {
      Animated.timing(progress, { toValue: 0.78, duration: 28000, useNativeDriver: false }).start();
    }
  }, [bootStatus, progress]);

  const isLocal = serverUrl && serverUrl.includes('192.168');
  const logoSize = width < 360 ? 84 : 104;

  const getStatusLabel = () => {
    if (bootStatus === 'ready') {
      return lang === 'bn' ? 'সার্ভার প্রস্তুত ✓' : 'Server Ready ✓';
    }
    if (bootStatus === 'offline') {
      return lang === 'bn'
        ? 'সার্ভারের সাথে সংযোগ পাওয়া যায়নি'
        : 'Could not reach server';
    }
    if (elapsed >= 6) {
      return lang === 'bn'
        ? `রেন্ডার সার্ভার চালু হচ্ছে (${elapsed} সে.)...`
        : `Waking cloud server (${elapsed}s)...`;
    }
    return lang === 'bn'
      ? 'সার্ভার ও ডেটা প্রস্তুত হচ্ছে...'
      : 'Connecting to CropLink server...';
  };

  const handleServerChoice = () => {
    Alert.alert(
      lang === 'bn' ? 'সার্ভার নির্বাচন' : 'Select Server',
      `${lang === 'bn' ? 'বর্তমান:' : 'Current:'} ${serverUrl}`,
      [
        {
          text: lang === 'bn' ? 'রেন্ডার ক্লাউড (Online)' : 'Render Cloud (Online)',
          onPress: () => onSwitchServer(RENDER_SERVER_URL),
        },
        {
          text: lang === 'bn' ? 'লোকাল পিসি (Local)' : 'Local PC',
          onPress: () => onSwitchServer(LOCAL_SERVER_URL),
        },
        { text: lang === 'bn' ? 'বাতিল' : 'Cancel', style: 'cancel' },
      ]
    );
  };

  const barWidth = progress.interpolate({
    inputRange: [0, 1],
    outputRange: ['10%', '100%'],
  });

  return (
    <LinearGradient
      colors={['#07150F', '#080C15', '#060910']}
      style={[
        styles.container,
        {
          paddingTop: Math.max(insets.top, 24),
          paddingBottom: Math.max(insets.bottom, 24),
        },
      ]}
    >
      <View style={styles.center}>
        <Animated.View style={{ transform: [{ scale: pulse }] }}>
          <CropLinkLogo size={logoSize} />
        </Animated.View>

        <Text style={styles.title}>
          Crop<Text style={styles.titleAccent}>Link</Text>
        </Text>
        <Text style={styles.tagline}>
          {lang === 'bn'
            ? 'কৃষকের ন্যায্যমূল্য ও এআই সিদ্ধান্ত প্ল্যাটফর্ম'
            : 'Grow Smarter. Sell Fairer.'}
        </Text>

        <View style={styles.progressBox}>
          <View style={styles.progressTrack}>
            <Animated.View
              style={[
                styles.progressFill,
                {
                  width: barWidth,
                  backgroundColor:
                    bootStatus === 'ready'
                      ? COLORS.neonGreen
                      : bootStatus === 'offline'
                        ? COLORS.dangerRed
                        : '#C8F169',
                },
              ]}
            />
          </View>
          <View style={styles.statusRow}>
            <View
              style={[
                styles.dot,
                {
                  backgroundColor:
                    bootStatus === 'ready'
                      ? COLORS.neonGreen
                      : bootStatus === 'offline'
                        ? COLORS.dangerRed
                        : COLORS.warningOrange,
                },
              ]}
            />
            <Text style={styles.statusText}>{getStatusLabel()}</Text>
          </View>
          <Text style={styles.modeText}>
            {isLocal ? 'Local Mode' : 'Cloud Mode (Render)'}
          </Text>
        </View>
      </View>

      <View style={styles.footer}>
        {(bootStatus === 'offline' || elapsed >= 8) && (
          <View style={styles.actionRow}>
            {bootStatus === 'offline' && (
              <TouchableOpacity style={styles.btnPrimary} onPress={onRetry}>
                <Ionicons name="refresh" size={16} color="#06121E" />
                <Text style={styles.btnPrimaryText}>
                  {lang === 'bn' ? 'আবার চেষ্টা' : 'Retry'}
                </Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={styles.btnGhost} onPress={handleServerChoice}>
              <Ionicons name="server-outline" size={15} color={COLORS.cyan} />
              <Text style={styles.btnGhostText}>
                {lang === 'bn' ? 'সার্ভার বদলান' : 'Switch Server'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnGhost} onPress={onSkip}>
              <Text style={styles.btnGhostText}>
                {lang === 'bn' ? 'এগিয়ে যান →' : 'Continue →'}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: 24,
    justifyContent: 'space-between',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    marginTop: 22,
    fontSize: 34,
    fontWeight: '800',
    color: COLORS.textPrimary,
    letterSpacing: -0.6,
  },
  titleAccent: {
    color: '#C8F169',
  },
  tagline: {
    marginTop: 6,
    fontSize: 13.5,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  progressBox: {
    width: '100%',
    maxWidth: 300,
    marginTop: 34,
    alignItems: 'center',
  },
  progressTrack: {
    width: '100%',
    height: 6,
    borderRadius: 999,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusText: {
    color: COLORS.textPrimary,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  modeText: {
    marginTop: 4,
    color: COLORS.textMuted,
    fontSize: 11,
  },
  footer: {
    minHeight: 56,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 10,
  },
  btnPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#C8F169',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
  },
  btnPrimaryText: {
    color: '#06121E',
    fontSize: 12.5,
    fontWeight: '700',
  },
  btnGhost: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
  },
  btnGhostText: {
    color: COLORS.textSecondary,
    fontSize: 12.5,
    fontWeight: '600',
  },
});
