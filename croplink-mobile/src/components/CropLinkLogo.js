import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Circle, Path, Line } from 'react-native-svg';
import { COLORS } from '../constants/theme';

export default function CropLinkLogo({ size = 40, showWordmark = false, textSize = 20 }) {
  return (
    <View style={styles.row}>
      <View style={[styles.badge, { width: size, height: size, borderRadius: size * 0.28 }]}>
        <Svg width={size * 0.86} height={size * 0.86} viewBox="0 0 32 32" fill="none">
          <Circle cx="16" cy="16" r="13.5" stroke="#10B981" strokeOpacity="0.72" strokeWidth="1.6" />
          <Line x1="16" y1="24.5" x2="16" y2="14.5" stroke="#C8F169" strokeWidth="2.1" strokeLinecap="round" />
          <Path d="M16 16.5C16 11.2 13 9.2 8.8 9.2C8.8 13.8 11.5 16.5 16 16.5Z" fill="#C8F169" />
          <Path d="M16 19.8C16 15 18.8 13.2 23 13.2C23 17.5 20.4 19.8 16 19.8Z" fill="#10B981" />
          <Circle cx="16" cy="10.2" r="1.5" fill="#38BDF8" />
        </Svg>
      </View>
      {showWordmark && (
        <Text style={[styles.word, { fontSize: textSize }]}>
          Crop<Text style={styles.wordAccent}>Link</Text>
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  badge: {
    backgroundColor: '#080C15',
    borderWidth: 1,
    borderColor: 'rgba(16, 185, 129, 0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  word: {
    color: COLORS.textPrimary,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  wordAccent: {
    color: '#C8F169',
  },
});
