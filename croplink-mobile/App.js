import React, { useState } from 'react';
import {
  StatusBar,
  StyleSheet,
  View,
  Text,
  TouchableOpacity,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, initialWindowMetrics, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { AuthProvider, useAuth } from './src/context/AuthContext';
import { COLORS } from './src/constants/theme';
import Header from './src/components/Header';
import SplashLoadingScreen from './src/components/SplashLoadingScreen';

// Screens
import LoginScreen from './src/screens/LoginScreen';
import DashboardScreen from './src/screens/DashboardScreen';
import DecisionScreen from './src/screens/DecisionScreen';
import GradingScreen from './src/screens/GradingScreen';
import MarketPricesScreen from './src/screens/MarketPricesScreen';
import AssistantScreen from './src/screens/AssistantScreen';
import PoolingScreen from './src/screens/PoolingScreen';
import OrdersScreen from './src/screens/OrdersScreen';
import HardwareScreen from './src/screens/HardwareScreen';

function MainApp() {
  const {
    user,
    booting,
    bootStatus,
    skipSplash,
    retryWake,
    serverUrl,
    switchServerUrl,
    t,
    lang,
  } = useAuth();
  const [currentTab, setCurrentTab] = useState('dashboard');
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const compact = width < 360;

  if (booting) {
    return (
      <SplashLoadingScreen
        lang={lang}
        bootStatus={bootStatus}
        serverUrl={serverUrl}
        onRetry={retryWake}
        onSkip={skipSplash}
        onSwitchServer={switchServerUrl}
      />
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  const renderScreen = () => {
    switch (currentTab) {
      case 'dashboard':
        return <DashboardScreen onNavigate={(screen) => setCurrentTab(screen)} />;
      case 'decision':
        return <DecisionScreen />;
      case 'grading':
        return <GradingScreen />;
      case 'market':
        return <MarketPricesScreen />;
      case 'assistant':
        return <AssistantScreen />;
      case 'pooling':
        return <PoolingScreen />;
      case 'orders':
        return <OrdersScreen />;
      case 'hardware':
        return <HardwareScreen />;
      default:
        return <DashboardScreen onNavigate={(screen) => setCurrentTab(screen)} />;
    }
  };

  const navItems = [
    { id: 'dashboard', label: t.dashboard, icon: 'grid-outline', activeIcon: 'grid' },
    { id: 'decision', label: lang === 'bn' ? 'সিদ্ধান্ত' : 'Decide', icon: 'calculator-outline', activeIcon: 'calculator' },
    { id: 'grading', label: lang === 'bn' ? 'গ্রেডিং' : 'Grade', icon: 'camera-outline', activeIcon: 'camera' },
    { id: 'market', label: lang === 'bn' ? 'বাজার দর' : 'Market', icon: 'trending-up-outline', activeIcon: 'trending-up' },
    { id: 'assistant', label: lang === 'bn' ? 'সহকারী' : 'AI Help', icon: 'chatbubbles-outline', activeIcon: 'chatbubbles' },
    { id: 'hardware', label: lang === 'bn' ? 'ডিভাইস' : 'Device', icon: 'hardware-chip-outline', activeIcon: 'hardware-chip' },
    { id: 'orders', label: lang === 'bn' ? 'অর্ডার' : 'Orders', icon: 'receipt-outline', activeIcon: 'receipt' },
  ];

  const getScreenTitle = () => {
    switch (currentTab) {
      case 'decision':
        return lang === 'bn' ? 'সিদ্ধান্ত ইঞ্জিন' : 'Decision Engine';
      case 'grading':
        return lang === 'bn' ? 'ফটো গ্রেডিং ও QR' : 'Photo Grading & QR';
      case 'market':
        return lang === 'bn' ? 'বাজার দর ও পূর্বাভাস' : 'Market & Forecast';
      case 'assistant':
        return lang === 'bn' ? 'সহকারী ও দর-কষাকষি' : 'AI Assistant';
      case 'pooling':
        return lang === 'bn' ? 'সাপ্লাই পুলিং' : 'Supply Pooling';
      case 'orders':
        return lang === 'bn' ? 'অর্ডার ও রিপোর্ট' : 'Orders & Evidence';
      case 'hardware':
        return lang === 'bn' ? 'স্মার্ট স্টোরেজ ডিভাইস' : 'Cold-Chain Device';
      default:
        return 'CropLink';
    }
  };

  return (
    <View style={styles.safeArea}>
      <StatusBar barStyle="light-content" backgroundColor={COLORS.bgDark} />
      <Header
        title={getScreenTitle()}
        showBack={currentTab !== 'dashboard'}
        onBack={() => setCurrentTab('dashboard')}
      />

      <View style={styles.screenContainer}>{renderScreen()}</View>

      {/* Bottom Navigation Bar with full clearance above Android & iOS system navigation bar */}
      <View
        style={[
          styles.bottomNav,
          { paddingBottom: Math.max(insets.bottom, 14) + 6 },
        ]}
      >
        {navItems.map((item) => {
          const isActive = currentTab === item.id;
          return (
            <TouchableOpacity
              key={item.id}
              onPress={() => setCurrentTab(item.id)}
              style={styles.navTab}
              activeOpacity={0.7}
            >
              <Ionicons
                name={isActive ? item.activeIcon : item.icon}
                size={compact ? 18 : 20}
                color={isActive ? COLORS.cyan : COLORS.textMuted}
              />
              <Text
                style={[
                  styles.navLabel,
                  compact && { fontSize: 9 },
                  isActive && styles.navLabelActive,
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.7}
                ellipsizeMode="tail"
              >
                {item.label}
              </Text>
              {isActive && <View style={styles.activeIndicator} />}
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <AuthProvider>
        <MainApp />
      </AuthProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: COLORS.bgDark,
  },
  screenContainer: {
    flex: 1,
    minHeight: 0,
  },
  bottomNav: {
    flexDirection: 'row',
    backgroundColor: '#0B1222',
    borderTopWidth: 1,
    borderTopColor: COLORS.borderLight,
    paddingTop: 10,
    paddingHorizontal: 4,
    minHeight: 60,
    justifyContent: 'space-around',
    alignItems: 'center',
  },
  navTab: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
    paddingHorizontal: 2,
    position: 'relative',
  },
  navLabel: {
    color: COLORS.textMuted,
    fontSize: 10.5,
    fontWeight: '600',
    marginTop: 4,
    textAlign: 'center',
  },
  navLabelActive: {
    color: COLORS.cyan,
    fontWeight: '700',
  },
  activeIndicator: {
    position: 'absolute',
    top: -10,
    width: 24,
    height: 3,
    borderRadius: 2,
    backgroundColor: COLORS.cyan,
  },
});
