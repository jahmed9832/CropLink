/*
  ======================================================================
   AGRIGUARD COLD-CHAIN & SPOILAGE DETECTOR  -  Firmware v4.3.4
   ESP32 + MQ135 + DHT11 + 128x64 OLED (SH1106) + 3 buttons + LED + buzzer
  ======================================================================
   v4.3.4 CHANGES (alerts / LED / buzzer / notifications / cloud):
     - LED + buzzer are driven by their own FreeRTOS task (10 ms period),
       so blinking and beeps are never delayed by OLED/I2C/WebServer/TLS.
     - Power-on self test: RED -> YELLOW -> GREEN -> beep (wiring check).
       LED_ACTIVE_HIGH / BUZZER_ACTIVE_HIGH flags for active-low wiring.
     - Buzzer reacts immediately: WARN = 3 beeps at once + reminder chirp,
       CRIT = continuous double-beep. Auto-silence is now 10 s (WARN) /
       30 s (CRIT) and CRIT re-sounds 30 s after being silenced.
     - SUDDEN-CHANGE detectors (work even before calibration):
         * Gas: Rs drop vs a slow self-tracking baseline (ignores slow
           MQ135 drift, catches spikes in ~1.5 s).
         * Humidity: rise vs the lowest value of the last ~30 s.
       Absolute limits (calibrated normal, profile ratios) still apply.
     - False-alert reduction: DHT median-of-3 filter, trimmed-mean ADC,
       sustained-tick confirmation (WARN 1.5 s, CRIT 1 s), 8 s clear hold.
     - ONE notification per incident: status JSON carries alert.episode
       (id) and alert.notify (true in exactly one message per incident
       / per level escalation). Event tag "alert_escalate" is also sent
       only for that one message (other updates use "alert_update").
       Backend/app should notify ONLY when alert.notify == true.
     - Cloud: status pushed every 1 s while an alert is active, net task
       polls every 10 ms, shorter HTTP fallback timeouts.
   ----------------------------------------------------------------------
   Libraries (Arduino Library Manager):
     - U8g2                      (olikraus)           >= 2.35
     - DHT sensor library        (Adafruit)           >= 1.4.6
     - Adafruit Unified Sensor   (Adafruit)           >= 1.1.14
     - ArduinoJson               (Benoit Blanchon)    >= 7.0.0
     - WebSockets                (Markus Sattler)     >= 2.4.1
     - LittleFS                  (ESP32 built-in core)
   Board: "ESP32 Dev Module"

   PIN MAP:
     - MQ135 Analog Out : GPIO 34 (ADC1 only! WARNING: if MQ135 is powered
                          from 5V, use a 10k+20k voltage divider on AO and set
                          MQ_VCC = 5.0, ADC_DIVIDER_RATIO = 1.5! Never feed 5V
                          directly to GPIO 34!)
     - DHT11 Data       : GPIO 4
     - OLED I2C         : SDA = GPIO 21, SCL = GPIO 22
     - BTN1 (GPIO 25)   : Short = Page / Dismiss Alert | Long = Open Crop Menu
     - BTN2 (GPIO 26)   : Short = Mute / Unmute Buzzer | Long = Calibrate (Temp + Gas)
     - BTN3 (GPIO 27)   : Short = Display ON / OFF     | Long = Reset Peaks
     - LEDs (optional)  : RED = GPIO 18, YELLOW = GPIO 17, GREEN = GPIO 19
     - Active Buzzer    : GPIO 23

   CONTROL MODEL:
     Buttons, Local REST/WS, Cloud WebSocket, HTTP Fallback, and USB-Serial
     all go through execCommand() / control helpers. Last command wins.
     Alerts are decided ONLY by local sensors. Cloud decisions just supply
     msg/msg2 text while a local alert is active.
  ======================================================================
*/

#include <Arduino.h>
#include <Wire.h>
#include <U8g2lib.h>
#include <DHT.h>
#include <Preferences.h>
#include <LittleFS.h>
#include <WiFi.h>
#include <esp_task_wdt.h>
#include <WiFiClientSecure.h>
#include <WebServer.h>
#include <WebSocketsServer.h>
#include <WebSocketsClient.h>
#include <HTTPClient.h>
#include <ESPmDNS.h>
#include <ArduinoJson.h>
#include <esp_system.h>
#include <time.h>
#include <math.h>

#define FW_VERSION "4.3.4"

// ======================================================================
//  USER CONFIG
// ======================================================================
constexpr const char* AP_PASSWORD         = "agriguard123";     // min 8 chars
constexpr const char* DEFAULT_WIFI_SSID   = "";
constexpr const char* DEFAULT_WIFI_PASS   = "";
constexpr const char* DEFAULT_BACKEND_URL = "https://agrisphere-backend-vb4o.onrender.com";
constexpr const char* DEFAULT_DEVICE_KEY  = "croplink_V1.0";    // provision per device via app
constexpr bool        SERIAL_TELEMETRY    = true;

// --- Pins ---
constexpr int MQ135_PIN   = 34;  // ADC1 only! See 5V divider warning above.
constexpr int DHT_PIN     = 4;
constexpr int BTN_NAV_PIN = 25;
constexpr int BTN_ACT_PIN = 26;
constexpr int BTN_SYS_PIN = 27;
constexpr int LED_RED_PIN = 18;
constexpr int LED_YEL_PIN = 17;
constexpr int LED_GRN_PIN = 19;
constexpr int BUZZER_PIN  = 23;
constexpr int VBAT_PIN    = 35;  // optional battery divider (100k+100k) on ADC1

// --- Output polarity (set false if LED/buzzer is wired to 3V3 = active LOW) ---
constexpr bool LED_ACTIVE_HIGH    = true;
constexpr bool BUZZER_ACTIVE_HIGH = true;

// --- Sensor selection (change DHT11 -> DHT22 for research-grade accuracy) ---
#define CLIMATE_SENSOR_TYPE DHT11
constexpr bool  HAS_BATTERY         = false;  // set true only if VBAT divider is wired
constexpr float VBAT_DIVIDER_RATIO  = 2.0f;

// --- MQ135 electrical constants ---
constexpr float MQ_VCC              = 3.3f;
constexpr float ADC_DIVIDER_RATIO   = 1.0f;
constexpr float RL_KOHMS            = 10.0f;
constexpr float CLEAN_AIR_FACTOR    = 3.6f;
constexpr float NH3_A               = 102.2f;
constexpr float NH3_B               = -2.473f;
constexpr bool  USE_TH_COMPENSATION = true;

// --- Quick-start & alert behaviour ---
constexpr uint32_t GAS_WARMUP_S       = 180;    // 3 min MQ135 heater warm-up before gas alerts
constexpr uint32_t PROVISIONAL_S      = 180;
constexpr uint32_t STABILIZE_S        = 180;
constexpr float    PROVISIONAL_DROP   = 0.25f;
constexpr float    RATE_WARN_PER_MIN  = 0.12f;
constexpr float    TEMP_DELTA_WARN    = 5.0f;   // +/- 5C from calibrated normal -> WARN
constexpr float    TEMP_DELTA_CRIT    = 10.0f;  // +/- 10C from calibrated normal -> CRIT
constexpr float    HUM_DELTA_WARN     = 15.0f;  // +15% from calibrated normal -> WARN
constexpr float    HUM_DELTA_CRIT     = 30.0f;  // +30% from calibrated normal -> CRIT
constexpr float    CAL_MAX_BASE_KOHM  = 350.0f; // above this MQ135 heater is not working (needs 5V) -> calibration refused
constexpr bool     REQUIRE_CAL_EVERY_BOOT = true;
constexpr uint8_t  CAL_STEPS          = 10;
constexpr uint32_t DHT_STALE_MS       = 30000;
constexpr uint32_t DECISION_TTL_MS    = 15000;
constexpr size_t   OFFLINE_MAX_LINES  = 2000;
constexpr const char* OFFLINE_LOG_PATH = "/offline_buf.ndjson";

// --- Alert timing (ticks are 500 ms) ---
constexpr uint8_t  ESC_TICKS_WARN     = 3;      // 1.5 s sustained before WARN
constexpr uint8_t  ESC_TICKS_CRIT     = 2;      // 1.0 s sustained before CRIT
constexpr uint8_t  CLEAR_TICKS        = 16;     // 8 s clean before level drops (no flapping)
constexpr unsigned long AUTO_MUTE_WARN_MS = 10000UL;  // WARN buzzer self-silences after 10 s
constexpr unsigned long AUTO_MUTE_CRIT_MS = 30000UL;  // CRIT buzzer self-silences after 30 s
constexpr unsigned long CRIT_RESOUND_MS   = 30000UL;  // silenced CRIT re-sounds after 30 s
constexpr unsigned long NOTIFY_REARM_MS   = 120000UL; // new notification only after 2 min without alert

// --- Sudden-change detectors ---
constexpr float GAS_JUMP_WARN   = 0.10f;   // Rs dropped 10% vs slow baseline -> WARN
constexpr float GAS_JUMP_CRIT   = 0.22f;   // Rs dropped 22% vs slow baseline -> CRIT
constexpr float GAS_JUMP_HYST   = 0.03f;
constexpr float GAS_JUMP_FREEZE = 0.05f;   // baseline stops following when drop >= 5%
constexpr float HUM_RISE_WARN   = 8.0f;    // +8 %RH within ~30 s -> WARN
constexpr float HUM_RISE_CRIT   = 15.0f;   // +15 %RH within ~30 s -> CRIT
constexpr float HUM_RISE_HYST   = 3.0f;
constexpr int   HUM_HIST_N      = 15;      // ~31 s of DHT samples
constexpr int   HUM_HIST_MIN    = 6;       // need >= 6 samples before judging

// --- Button timing ---
constexpr uint8_t       BTN_SAMPLE_MS      = 2;     // button task sample period
constexpr uint8_t       BTN_STABLE_SAMPLES = 5;     // 5 x 2ms = 10ms press debounce
constexpr uint8_t       BTN_RELEASE_SAMPLES = 12;   // 12 x 2ms = 24ms release debounce
constexpr unsigned long LONG_PRESS_MS      = 550;

// ======================================================================
//  SENSOR DRIVER ABSTRACTION (swap DHT11 -> DHT22 / SHT31 cleanly)
// ======================================================================
struct SensorDriver {
  virtual bool begin() = 0;
  virtual bool read(float& tempC, float& humPct) = 0;
  virtual const char* name() const = 0;
  virtual ~SensorDriver() {}
};

class DhtClimateDriver : public SensorDriver {
  DHT dht;
  const char* label;
public:
  DhtClimateDriver(uint8_t pin, uint8_t type, const char* lbl) : dht(pin, type), label(lbl) {}
  bool begin() override { dht.begin(); return true; }
  bool read(float& tempC, float& humPct) override {
    float h = dht.readHumidity();
    float t = dht.readTemperature();
    if (isnan(h) || isnan(t)) return false;
    tempC = t;
    humPct = h;
    return true;
  }
  const char* name() const override { return label; }
};

// ======================================================================
//  DATA STRUCTURES
// ======================================================================
struct Profile {
  char  code[8];
  char  name[20];
  float ratioWarn;
  float ratioCrit;
  float tempMax;
  float tempMin;
  float humMax;
  float shelfRefH;
  float q10;
};

constexpr uint8_t MAX_PROFILES = 4;

const Profile DEFAULT_PROFILES[MAX_PROFILES] = {
  // code     name            rWarn  rCrit  tMax   tMin   hMax   shelfH  q10
  { "VEG",    "VEGETABLE",    0.85f, 0.65f, 28.0f,  1.0f, 90.0f,  48.0f, 2.5f },
  { "FRUIT",  "FRUITS",       0.88f, 0.68f, 26.0f,  8.0f, 82.0f,  96.0f, 2.3f },
  { "MILK",   "MILK/LIQUID",  0.86f, 0.70f, 10.0f,  1.0f, 80.0f,   5.0f, 3.0f },
  { "GRAIN",  "GRAIN",        0.86f, 0.68f, 30.0f,  5.0f, 65.0f, 720.0f, 1.8f }
};

struct Settings {
  char     deviceName[24];
  char     wifiSsid[33];
  char     wifiPass[65];
  char     backendUrl[128];
  char     deviceKey[33];
  uint16_t postIntervalS;
  bool     buzzerEnabled;
  bool     lockManual;
  uint16_t screenTimeoutS;
  uint8_t  shelfWarnPct;
  uint8_t  shelfCritPct;
  uint8_t  autoUnmuteMin;
  bool     driftTrackEn;
};

enum AlertLevel : uint8_t { ALERT_NONE = 0, ALERT_WARN = 1, ALERT_CRIT = 2 };
enum CmdSrc     : uint8_t { SRC_MANUAL = 0, SRC_APP = 1, SRC_CLOUD = 2, SRC_SERIAL = 3 };
const char* const SRC_NAMES[] = { "MANUAL", "APP", "CLOUD", "USB" };

constexpr uint16_t R_GAS_WARN       = 1 << 0;
constexpr uint16_t R_GAS_CRIT       = 1 << 1;
constexpr uint16_t R_TEMP_HI        = 1 << 2;
constexpr uint16_t R_TEMP_LO        = 1 << 3;
constexpr uint16_t R_HUM_HI         = 1 << 4;
constexpr uint16_t R_SHELF_WARN     = 1 << 5;
constexpr uint16_t R_SHELF_CRIT     = 1 << 6;
constexpr uint16_t R_RATE           = 1 << 7;
constexpr uint16_t R_SENSOR         = 1 << 8;
constexpr uint16_t R_GAS_JUMP       = 1 << 9;
constexpr uint16_t R_GAS_JUMP_CRIT  = 1 << 10;
constexpr uint16_t R_HUM_RISE       = 1 << 11;
constexpr uint16_t R_HUM_RISE_CRIT  = 1 << 12;

// Button events produced by the button task, consumed by loop()
enum BtnId   : uint8_t { BTN_ID_NAV = 0, BTN_ID_ACT = 1, BTN_ID_SYS = 2 };
enum BtnType : uint8_t { BTN_SHORT = 0, BTN_LONG = 1 };
struct BtnMsg { uint8_t id; uint8_t type; };

struct CloudDecision {
  bool       valid = false;
  uint8_t    level = 0;
  uint8_t    riskPct = 0;
  uint32_t   cfgVersion = 0;
  unsigned long receivedMs = 0;
  char       msg[16]  = "";
  char       msg2[20] = "";
};

// ======================================================================
//  GLOBALS
// ======================================================================
U8G2_SH1106_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
DhtClimateDriver dhtDriver(DHT_PIN, CLIMATE_SENSOR_TYPE, CLIMATE_SENSOR_TYPE == DHT22 ? "DHT22" : "DHT11");
SensorDriver* climateSensor = &dhtDriver;

Preferences prefs;
WebServer server(80);
WebSocketsServer wsServer(81);
WebSocketsClient wsClient;

Profile  profiles[MAX_PROFILES];
Settings cfg;

char deviceId[16];
char apName[20];
const char* bootReasonStr = "POWERON";

// persistent
float    rsCleanAir        = 125.47f;
float    tempBase          = NAN;     // calibrated normal temperature
float    humBase           = NAN;     // calibrated normal humidity
float    tempBandC         = 5.0f;    // allowed +/- deg C around tempBase when calibrated
bool     storageModeActive = false;
bool     sessionCalibrated = false;
bool     gasCalibrated     = false;   // true only after a real clean-air calibration this session
uint16_t targetStorageDays = 0;
uint8_t  currentProfileIdx = 0;
float    consumedFrac      = 0.0f;
float    batchSec          = 0.0f;
uint32_t lastBatchEpoch    = 0;
uint32_t sessionId         = 0;
uint32_t sessionStartTs    = 0;
float    estGoodH          = 48.0f;
bool     offlineElapsedApplied = true;   // every boot = new session; never replay the power-off gap
uint32_t cfgVersion        = 1;

// live metrics
float lastTemp = NAN, lastHum = NAN, lastDewPt = NAN;
float lastVout = 0, lastRs = 125.47f, lastRatio = 1.0f, lastNh3 = 4.5f;
float bootFirstRatio = -1.0f;
float gasConfidence  = 0.25f;
unsigned long lastDhtOkMs = 0;
float minRatioSession = 1.0f, maxTempSession = -99.0f, maxHumSession = 0.0f;
float ratioDropPerMin = 0.0f;
float lastRatePerH = 0.0f, remainingH = 999.0f;
uint32_t seqCounter = 0;

// sudden-change state
float gasSlow = -1.0f;            // slow self-tracking Rs baseline (kOhm)
float gasJumpFrac = 0.0f;         // (gasSlow - Rs) / gasSlow, positive when gas rises
float humHist[HUM_HIST_N];
uint8_t humHistCount = 0, humHistHead = 0;
float humRise = 0.0f;             // current RH minus lowest RH of last ~30 s
float dhtTBuf[3], dhtHBuf[3];
uint8_t dhtFill = 0, dhtIdx = 0;

// baseline drift tracker
unsigned long driftStableStartMs = 0;
unsigned long lastDriftNudgeMs   = 0;

// filters / history
constexpr int FILTER_SIZE = 10;
float rsBuffer[FILTER_SIZE];
int bufferIndex = 0;
bool bufferFilled = false;
float rateHist[7];
uint8_t rateCount = 0;
constexpr int TREND_N = 60;
uint8_t trend[TREND_N];
int trendCount = 0;

enum BootStage : uint8_t { STAGE_CROP_MENU = 0, STAGE_CALIB_PROMPT = 1, STAGE_RUNNING = 2 };
BootStage bootStage = STAGE_CROP_MENU;
unsigned long bootStageMs = 0;
uint8_t menuSel = 0;

// alert & cloud decision state
AlertLevel localAlert = ALERT_NONE;
AlertLevel currentAlert = ALERT_NONE;
uint16_t currentReasons = 0;
uint16_t activeAlertReasons = 0;
CloudDecision cloudDec;
bool alarmMuted = false;
bool alertDismissed = false;
unsigned long muteSinceMs = 0;
bool autoMuteDone = false;
float rsCalibratedRef = 120.0f;
unsigned long alertStartedMs = 0;
unsigned long alertAckUntilMs = 0;
uint8_t escCnt = 0, clearCnt = 0;
const char* eventTag = "boot";

// one-notification-per-incident state
uint32_t alertEpisodeId = 0;
AlertLevel episodeMaxLevel = ALERT_NONE;
unsigned long episodeLastActiveMs = 0;
volatile bool notifyPending = false;
volatile bool statusHasNotify = false;
uint32_t localNotifiedKey = 0;

// UI state (2 pages + auto alert screen)
bool screenSleep = false;
uint8_t uiPage = 0;
constexpr uint8_t TOTAL_PAGES = 2;
unsigned long lastActivityMs = 0;
bool toastActive = false; unsigned long toastUntil = 0;
unsigned long logoSplashUntil = 0;
char toastTitle[24] = "", toastSub[24] = "";
volatile bool beepActive = false; volatile unsigned long beepUntil = 0;
volatile bool testActive = false; volatile unsigned long testUntil = 0;
uint8_t lastCtrlSrc = SRC_MANUAL;

// calibration state machine
bool calActive = false; uint8_t calStep = 0; float calSum = 0; unsigned long calNextMs = 0;
float calMinRs = 1e9f, calMaxRs = 0.0f;
bool calWaitWarmup = false;
bool gasAutoCalOnly = false;
bool calForceThisRun = false;
CmdSrc calWaitSrc = SRC_MANUAL;
unsigned long bootMs = 0;

// network shared state
String statusJson = "{}";
constexpr int CMD_RX_CAP = 4;
String pendingCmdRing[CMD_RX_CAP];
int cmdRxHead = 0, cmdRxTail = 0, cmdRxCount = 0;
constexpr int CLOUD_TX_CAP = 12;
String cloudTxRing[CLOUD_TX_CAP];
int cloudTxHead = 0, cloudTxTail = 0, cloudTxCount = 0;
SemaphoreHandle_t jsonMutex;
SemaphoreHandle_t fsMutex;
volatile bool pushNow = false;
volatile bool reconnectCloudWs = false;
volatile bool appOnlineBackend = false;
String httpAckCmdId = "";
bool httpAckOk = true;
String httpAckErr = "";
volatile bool httpAckPending = false;
volatile uint8_t backendState = 0;   // 0=off, 1=ok, 2=error
volatile int lastHttpCode = 0;
volatile bool wsCloudConnected = false;
volatile bool cloudWsStarted = false;
bool profilesRequested = false;
bool littleFsReady = false;
unsigned long lastOfflineReplayMs = 0;

// button event queue (filled by buttonTask, drained by loop)
QueueHandle_t btnQueue = nullptr;

// non-blocking serial telemetry
String serialOut;
size_t serialPos = 0;

bool gasWarmedUp();
void renderUI();
void publishNow();
void queueCloudSend(const String& msg);
void refreshStatusJson();
String processBody(const String& body, CmdSrc src, bool trusted, const char* hdrKey, bool* authFail);

// ======================================================================
//  SMALL HELPERS
// ======================================================================
static inline bool deadlineReached(unsigned long deadline) {
  return (int32_t)(millis() - deadline) >= 0;
}

static float rnd(float v, int d) {
  float m = powf(10.0f, (float)d);
  return roundf(v * m) / m;
}

static inline void ledWrite(int pin, bool on) { digitalWrite(pin, (on == LED_ACTIVE_HIGH) ? HIGH : LOW); }
static inline void buzWrite(bool on)          { digitalWrite(BUZZER_PIN, (on == BUZZER_ACTIVE_HIGH) ? HIGH : LOW); }

static float med3(float a, float b, float c) {
  return fmaxf(fminf(a, b), fminf(fmaxf(a, b), c));
}

bool validDht() {
  return lastDhtOkMs != 0 && (millis() - lastDhtOkMs) < DHT_STALE_MS && !isnan(lastTemp) && !isnan(lastHum);
}

bool validGas() {
  return lastVout > 0.08f && lastVout < (MQ_VCC - 0.08f) && lastRs >= 1.0f && lastRs <= 5000.0f;
}

bool isProvisional() { return (millis() - bootMs) < (PROVISIONAL_S * 1000UL); }
bool isStabilizing() { return (millis() - bootMs) < (STABILIZE_S * 1000UL); }

uint32_t warmupRemainingS() {
  uint32_t el = (millis() - bootMs) / 1000UL;
  return el >= STABILIZE_S ? 0 : STABILIZE_S - el;
}

void updateGasConfidence() {
  uint32_t el = (millis() - bootMs) / 1000UL;
  if (el < PROVISIONAL_S) {
    gasConfidence = 0.25f + 0.25f * ((float)el / (float)PROVISIONAL_S);
  } else if (el < STABILIZE_S) {
    float frac = (float)(el - PROVISIONAL_S) / (float)(STABILIZE_S - PROVISIONAL_S);
    gasConfidence = 0.50f + 0.50f * frac;
  } else {
    gasConfidence = 1.0f;
  }
}

void startBeep(unsigned long ms) { beepUntil = millis() + ms; beepActive = true; }
void markActivity() { lastActivityMs = millis(); }

// Forget any running alert + notification episode (profile change, recalibration, ...)
void clearAlertState() {
  localAlert = ALERT_NONE; currentAlert = ALERT_NONE;
  escCnt = clearCnt = 0;
  episodeMaxLevel = ALERT_NONE;
  notifyPending = false;
}

void fmtDuration(float hours, char* out, size_t n) {
  if (hours >= 990.0f) { snprintf(out, n, ">40d"); return; }
  uint32_t m = (uint32_t)(hours * 60.0f + 0.5f);
  if (m < 60)            snprintf(out, n, "%um", (unsigned)m);
  else if (m < 48 * 60)  snprintf(out, n, "%uh %02um", (unsigned)(m / 60), (unsigned)(m % 60));
  else                   snprintf(out, n, "%ud %uh", (unsigned)(m / 1440), (unsigned)((m % 1440) / 60));
}

const char* getBootReasonStr() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON:  return "POWERON";
    case ESP_RST_SW:       return "SW_RESET";
    case ESP_RST_PANIC:    return "PANIC";
    case ESP_RST_WDT:
    case ESP_RST_TASK_WDT: return "WDT";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    default:               return "OTHER";
  }
}

// ======================================================================
//  PERSISTENCE (NVS + LittleFS offline ring buffer)
// ======================================================================
bool profileValid(const Profile& p) {
  return p.ratioWarn > 0.3f && p.ratioWarn < 1.3f && p.ratioCrit > 0.1f && p.ratioCrit < p.ratioWarn &&
         p.tempMin < p.tempMax && p.tempMax < 80.0f && p.tempMin > -40.0f &&
         p.humMax >= 20.0f && p.humMax <= 100.0f &&
         p.shelfRefH >= 0.5f && p.shelfRefH <= 5000.0f && p.q10 >= 1.0f && p.q10 <= 6.0f;
}

void setDefaultCfg() {
  strlcpy(cfg.deviceName, "AgriGuard", sizeof(cfg.deviceName));
  strlcpy(cfg.wifiSsid, DEFAULT_WIFI_SSID, sizeof(cfg.wifiSsid));
  strlcpy(cfg.wifiPass, DEFAULT_WIFI_PASS, sizeof(cfg.wifiPass));
  strlcpy(cfg.backendUrl, DEFAULT_BACKEND_URL, sizeof(cfg.backendUrl));
  strlcpy(cfg.deviceKey, DEFAULT_DEVICE_KEY, sizeof(cfg.deviceKey));
  cfg.postIntervalS = 2; cfg.buzzerEnabled = true; cfg.lockManual = false;
  cfg.screenTimeoutS = 0; cfg.shelfWarnPct = 70; cfg.shelfCritPct = 90; cfg.autoUnmuteMin = 10;
  cfg.driftTrackEn = true;
}

void saveProfiles() {
  prefs.begin("agriguard", false);
  prefs.putBytes("profiles", profiles, sizeof(profiles));
  prefs.putUInt("cfgVer", cfgVersion);
  prefs.end();
}

void saveBatch() {
  prefs.begin("agriguard", false);
  prefs.putFloat("consumed", consumedFrac);
  prefs.putFloat("batchSec", batchSec);
  prefs.putUChar("profile", currentProfileIdx);
  prefs.putUInt("sesId", sessionId);
  time_t nowT = time(nullptr);
  if (nowT > 1700000000) {
    lastBatchEpoch = (uint32_t)nowT;
    prefs.putUInt("lastTs", lastBatchEpoch);
  }
  prefs.end();
}

void saveSettings() {
  prefs.begin("agriguard", false);
  prefs.putFloat("rsBase", rsCleanAir);
  prefs.putFloat("rsRef", rsCalibratedRef);
  prefs.putFloat("tBase", tempBase);
  prefs.putFloat("hBase", humBase);
  prefs.putFloat("tBand", tempBandC);
  prefs.putBool("stMode", storageModeActive);
  prefs.putBool("sesCal", sessionCalibrated);
  prefs.putUShort("stDays", targetStorageDays);
  prefs.putUInt("cfgVer", cfgVersion);
  prefs.putString("devName", cfg.deviceName);
  prefs.putString("ssid", cfg.wifiSsid);
  prefs.putString("wpass", cfg.wifiPass);
  prefs.putString("burl", cfg.backendUrl);
  prefs.putString("dkey", cfg.deviceKey);
  prefs.putUShort("postS", cfg.postIntervalS);
  prefs.putBool("buzz", cfg.buzzerEnabled);
  prefs.putBool("lock", cfg.lockManual);
  prefs.putUShort("scrTo", cfg.screenTimeoutS);
  prefs.putUChar("shWarn", cfg.shelfWarnPct);
  prefs.putUChar("shCrit", cfg.shelfCritPct);
  prefs.putUChar("unmute", cfg.autoUnmuteMin);
  prefs.putBool("drift", cfg.driftTrackEn);
  prefs.end();
}

void loadAll() {
  setDefaultCfg();
  memcpy(profiles, DEFAULT_PROFILES, sizeof(profiles));
  prefs.begin("agriguard", false);
  rsCleanAir        = prefs.getFloat("rsBase", 125.47f);
  rsCalibratedRef   = prefs.getFloat("rsRef", rsCleanAir);
  tempBase          = prefs.getFloat("tBase", NAN);
  humBase           = prefs.getFloat("hBase", NAN);
  tempBandC         = prefs.getFloat("tBand", 5.0f);
  storageModeActive = prefs.getBool("stMode", false);
  sessionCalibrated = REQUIRE_CAL_EVERY_BOOT ? false : prefs.getBool("sesCal", !isnan(tempBase));
  gasCalibrated = sessionCalibrated;
  if (REQUIRE_CAL_EVERY_BOOT) { tempBase = NAN; humBase = NAN; gasCalibrated = false; tempBandC = TEMP_DELTA_WARN; }
  targetStorageDays = prefs.getUShort("stDays", 0);
  cfgVersion        = prefs.getUInt("cfgVer", 1);
  currentProfileIdx = prefs.getUChar("profile", 0);
  if (currentProfileIdx >= MAX_PROFILES) currentProfileIdx = 0;
  consumedFrac      = constrain(prefs.getFloat("consumed", 0.0f), 0.0f, 1.0f);
  batchSec          = prefs.getFloat("batchSec", 0.0f);
  lastBatchEpoch    = prefs.getUInt("lastTs", 0);
  sessionId         = prefs.getUInt("sesId", 0);

  strlcpy(cfg.deviceName, prefs.getString("devName", cfg.deviceName).c_str(), sizeof(cfg.deviceName));
  strlcpy(cfg.wifiSsid,   prefs.getString("ssid",    cfg.wifiSsid).c_str(),   sizeof(cfg.wifiSsid));
  strlcpy(cfg.wifiPass,   prefs.getString("wpass",   cfg.wifiPass).c_str(),   sizeof(cfg.wifiPass));
  strlcpy(cfg.backendUrl, prefs.getString("burl",    cfg.backendUrl).c_str(), sizeof(cfg.backendUrl));
  strlcpy(cfg.deviceKey,  prefs.getString("dkey",    cfg.deviceKey).c_str(),  sizeof(cfg.deviceKey));
  cfg.postIntervalS  = prefs.getUShort("postS", cfg.postIntervalS);
  cfg.buzzerEnabled  = prefs.getBool("buzz", cfg.buzzerEnabled);
  cfg.lockManual     = prefs.getBool("lock", cfg.lockManual);
  cfg.screenTimeoutS = prefs.getUShort("scrTo", cfg.screenTimeoutS);
  cfg.shelfWarnPct   = prefs.getUChar("shWarn", cfg.shelfWarnPct);
  cfg.shelfCritPct   = prefs.getUChar("shCrit", cfg.shelfCritPct);
  cfg.autoUnmuteMin  = prefs.getUChar("unmute", cfg.autoUnmuteMin);
  cfg.driftTrackEn   = prefs.getBool("drift", cfg.driftTrackEn);
  if (cfg.postIntervalS < 1 || cfg.postIntervalS > 3600) cfg.postIntervalS = 2;
  if (cfg.shelfCritPct <= cfg.shelfWarnPct) { cfg.shelfWarnPct = 70; cfg.shelfCritPct = 90; }

  if (prefs.getBytesLength("profiles") == sizeof(profiles)) {
    prefs.getBytes("profiles", profiles, sizeof(profiles));
    for (uint8_t i = 0; i < MAX_PROFILES; i++) {
      profiles[i].code[sizeof(profiles[i].code) - 1] = 0;
      profiles[i].name[sizeof(profiles[i].name) - 1] = 0;
      if (!profileValid(profiles[i])) profiles[i] = DEFAULT_PROFILES[i];
    }
  }
  prefs.end();
}

void bufferOfflineSample(const String& jsonLine) {
  if (!littleFsReady || !fsMutex) return;
  if (xSemaphoreTake(fsMutex, pdMS_TO_TICKS(100)) != pdTRUE) return;
  File f = LittleFS.open(OFFLINE_LOG_PATH, FILE_APPEND);
  if (!f) { xSemaphoreGive(fsMutex); return; }
  if (f.size() > OFFLINE_MAX_LINES * 600) {
    f.close();
    LittleFS.remove("/offline_buf_prev.ndjson");
    LittleFS.rename(OFFLINE_LOG_PATH, "/offline_buf_prev.ndjson");
    f = LittleFS.open(OFFLINE_LOG_PATH, FILE_APPEND);
    if (!f) { xSemaphoreGive(fsMutex); return; }
  }
  f.println(jsonLine);
  f.close();
  xSemaphoreGive(fsMutex);
}

void replayOfflineSamples() {
  if (!littleFsReady || !wsCloudConnected || !fsMutex) return;
  int qCount = 0;
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  qCount = cloudTxCount;
  xSemaphoreGive(jsonMutex);
  if (qCount >= (CLOUD_TX_CAP - 3)) return;

  if (xSemaphoreTake(fsMutex, pdMS_TO_TICKS(50)) != pdTRUE) return;
  const char* path = LittleFS.exists(OFFLINE_LOG_PATH) ? OFFLINE_LOG_PATH
                   : (LittleFS.exists("/offline_buf_prev.ndjson") ? "/offline_buf_prev.ndjson" : nullptr);
  if (!path) { xSemaphoreGive(fsMutex); return; }

  static uint32_t replayOffCur = 0, replayOffPrev = 0;
  bool isPrev = !LittleFS.exists(OFFLINE_LOG_PATH);
  uint32_t& replayOff = isPrev ? replayOffPrev : replayOffCur;
  File f = LittleFS.open(path, FILE_READ);
  if (!f) { xSemaphoreGive(fsMutex); return; }
  if (replayOff > f.size()) replayOff = 0;
  f.seek(replayOff);
  int sent = 0;
  while (f.available() && sent < 8) {
    String line = f.readStringUntil('\n');
    line.trim();
    if (line.length() < 10) continue;
    // buffered samples must never trigger a push notification
    line.replace("\"notify\":true", "\"notify\":false");
    int idx = line.indexOf("\"buffered\":false");
    if (idx > 0) line.replace("\"buffered\":false", "\"buffered\":true");
    queueCloudSend(line);
    sent++;
  }
  replayOff = f.position();
  bool done = !f.available();
  f.close();
  if (done) {
    LittleFS.remove(path);
    replayOff = 0;
  }
  xSemaphoreGive(fsMutex);
}

// ======================================================================
//  SENSOR MATH
// ======================================================================
// 16 samples, highest and lowest dropped -> much less ADC noise than a plain mean
float readAdcVolts() {
  uint32_t sum = 0, mn = 0xFFFFFFFFu, mx = 0;
  constexpr int samples = 16;
  for (int i = 0; i < samples; i++) {
    uint32_t v = analogReadMilliVolts(MQ135_PIN);
    sum += v;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
    delayMicroseconds(80);
  }
  return ((sum - mn - mx) / (float)(samples - 2)) / 1000.0f;
}

float calcRs(float vOut) {
  if (vOut >= MQ_VCC - 0.01f) vOut = MQ_VCC - 0.01f;
  if (vOut <= 0.01f) return 999999.0f;
  return RL_KOHMS * ((MQ_VCC - vOut) / vOut);
}

float correctionFactor(float t, float h) {
  float f;
  if (t < 20.0f) f = 0.00035f * t * t - 0.02718f * t + 1.39538f - (h - 33.0f) * 0.0018f;
  else           f = -0.003333f * t - 0.001923f * h + 1.130128f;
  return constrain(f, 0.5f, 1.5f);
}

float correctedRs(float vSensor) {
  float rs = calcRs(vSensor);
  if (USE_TH_COMPENSATION && validDht()) rs /= correctionFactor(lastTemp, lastHum);
  return rs;
}

float emaRs = -1.0f;

float smoothRs(float newRs) {
  if (emaRs < 0.0f) { emaRs = newRs; return emaRs; }
  // Fast-attack EMA: 0.5 on gas spike (Rs drop), 0.35 on recovery
  float alpha = (newRs < emaRs) ? 0.50f : 0.35f;
  emaRs = alpha * newRs + (1.0f - alpha) * emaRs;
  return emaRs;
}

float readBatteryVolts() {
  if (!HAS_BATTERY) return NAN;
  uint32_t mv = analogReadMilliVolts(VBAT_PIN);
  float v = (mv / 1000.0f) * VBAT_DIVIDER_RATIO;
  if (v < 2.5f || v > 5.0f) return NAN; // unconnected pin
  return v;
}

float calcDewPoint(float tempC, float humPct) {
  if (isnan(tempC) || isnan(humPct) || humPct <= 0.0f) return NAN;
  constexpr float a = 17.62f, b = 243.12f;
  float alpha = ((a * tempC) / (b + tempC)) + logf(humPct / 100.0f);
  return (b * alpha) / (a - alpha);
}

float ratioNorm(float r) {
  float n = (r - 0.50f) / 0.55f;
  return constrain(n, 0.0f, 1.0f);
}

// ---- humidity sudden-rise tracker (called on every good DHT sample) ----
void pushHumSample(float h) {
  humHist[humHistHead] = h;
  humHistHead = (humHistHead + 1) % HUM_HIST_N;
  if (humHistCount < HUM_HIST_N) humHistCount++;
}

void updateHumRise() {
  if (humHistCount < HUM_HIST_MIN || isnan(lastHum)) { humRise = 0.0f; return; }
  float mn = 1000.0f;
  for (int i = 1; i < humHistCount; i++) {      // i = 0 is the newest sample, skip it
    int idx = (humHistHead - 1 - i + 2 * HUM_HIST_N) % HUM_HIST_N;
    if (humHist[idx] < mn) mn = humHist[idx];
  }
  humRise = (mn > 999.0f) ? 0.0f : (lastHum - mn);
  if (humRise < 0.0f) humRise = 0.0f;
}

// ---- gas sudden-change tracker (called every 500 ms tick) ----
void updateGasSlow() {
  if (!gasWarmedUp() || !validGas()) { gasSlow = -1.0f; gasJumpFrac = 0.0f; return; }
  if (gasSlow < 0.0f) { gasSlow = lastRs; gasJumpFrac = 0.0f; return; }
  gasJumpFrac = (gasSlow - lastRs) / gasSlow;
  if (gasJumpFrac < GAS_JUMP_FREEZE) {
    float a = (lastRs < gasSlow) ? 0.003f : 0.006f;   // tau ~ 2-4 min
    gasSlow += a * (lastRs - gasSlow);
  } else {
    gasSlow += 0.0001f * (lastRs - gasSlow);          // event in progress: almost frozen
  }
}

void trackBaselineDrift() {
  if (!cfg.driftTrackEn || !sessionCalibrated || isStabilizing() || calActive || currentAlert != ALERT_NONE) {
    driftStableStartMs = 0;
    return;
  }
  if (lastRatio >= 0.97f && lastRatio <= 1.05f && validDht()) {
    unsigned long now = millis();
    if (driftStableStartMs == 0) driftStableStartMs = now;
    if ((now - driftStableStartMs) > 1800000UL && (now - lastDriftNudgeMs) > 3600000UL) {
      float delta = constrain(lastRs - rsCleanAir, -rsCleanAir * 0.005f, rsCleanAir * 0.005f);
      float nextBase = rsCleanAir + delta;
      float loCap = rsCalibratedRef * 0.90f;
      float hiCap = rsCalibratedRef * 1.10f;
      rsCleanAir = constrain(nextBase, loCap, hiCap);
      lastDriftNudgeMs = now;
      saveSettings();
      eventTag = "baseline_drift_nudge";
      pushNow = true;
    }
  } else {
    driftStableStartMs = 0;
  }
}

// ======================================================================
//  SHELF-LIFE MODEL (Q10 + Humidity + Chill + Gas)
// ======================================================================
float gasSpoilFrac() {
  if (isProvisional() || !gasCalibrated) return 0.0f;
  const Profile& p = profiles[currentProfileIdx];
  float x = (p.ratioWarn - lastRatio) / (p.ratioWarn - p.ratioCrit);
  return constrain(x, 0.0f, 1.0f);
}

float currentRatePerHour() {
  const Profile& p = profiles[currentProfileIdx];
  float t = isnan(lastTemp) ? 25.0f : lastTemp;
  float f = powf(p.q10, (t - 25.0f) / 10.0f);
  if (!isnan(lastHum) && lastHum >= p.humMax) f *= 1.25f;
  if (t < p.tempMin) f *= 1.2f;
  f *= (1.0f + 2.0f * gasSpoilFrac());
  return f / p.shelfRefH;
}

void shelfTick(float dtS) {
  float rate = currentRatePerHour();
  if (sessionCalibrated) {
    consumedFrac += rate * (dtS / 3600.0f);
    if (consumedFrac > 1.0f) consumedFrac = 1.0f;
    batchSec += dtS;
  }
  lastRatePerH = rate;
  remainingH = (1.0f - consumedFrac) / fmaxf(rate, 1e-5f);
  if (remainingH > 9999.0f) remainingH = 9999.0f;
}

// ======================================================================
//  ALERT ENGINE + CLOUD DECISION MERGE
// ======================================================================
float effTempMax(const Profile& p) {
  return !isnan(tempBase) ? (tempBase + tempBandC) : p.tempMax;
}
float effTempMin(const Profile& p) {
  float m = !isnan(tempBase) ? (tempBase - tempBandC) : p.tempMin;
  return fminf(m, effTempMax(p) - 0.5f);
}

bool gasWarmedUp() {
  return (millis() - bootMs) >= (unsigned long)GAS_WARMUP_S * 1000UL;
}

uint16_t computeReasons() {
  const Profile& p = profiles[currentProfileIdx];
  uint16_t r = 0;
  bool dhtOk = validDht();

  // ---- sudden-change detectors: active even before calibration ----
  if (dhtOk) {
    bool wasCrit = currentReasons & R_HUM_RISE_CRIT;
    bool wasAny  = currentReasons & (R_HUM_RISE | R_HUM_RISE_CRIT);
    if (humRise >= (HUM_RISE_CRIT - (wasCrit ? HUM_RISE_HYST : 0.0f))) r |= R_HUM_RISE_CRIT;
    else if (humRise >= (HUM_RISE_WARN - (wasAny ? HUM_RISE_HYST : 0.0f))) r |= R_HUM_RISE;
  }
  if (gasWarmedUp() && gasSlow > 0.0f && validGas()) {
    bool wasCrit = currentReasons & R_GAS_JUMP_CRIT;
    bool wasAny  = currentReasons & (R_GAS_JUMP | R_GAS_JUMP_CRIT);
    if (gasJumpFrac >= (GAS_JUMP_CRIT - (wasCrit ? GAS_JUMP_HYST : 0.0f))) r |= R_GAS_JUMP_CRIT;
    else if (gasJumpFrac >= (GAS_JUMP_WARN - (wasAny ? GAS_JUMP_HYST : 0.0f))) r |= R_GAS_JUMP;
  }

  // Absolute limits need the room calibration
  if (!sessionCalibrated) return r;

  // Fail-safe: alert if climate sensor is disconnected/stale
  if (!dhtOk) {
    r |= R_SENSOR;
  } else {
    float effMax = effTempMax(p);
    float effMin = effTempMin(p);
    float hTemp = (currentReasons & R_TEMP_HI) ? 0.5f : 0.0f;
    float lTemp = (currentReasons & R_TEMP_LO) ? 0.5f : 0.0f;
    float hHum  = (currentReasons & R_HUM_HI)  ? 2.0f : 0.0f;
    if (lastTemp > (effMax - hTemp)) r |= R_TEMP_HI;
    if (lastTemp < (effMin + lTemp)) r |= R_TEMP_LO;
    float humLim = !isnan(humBase) ? (humBase + HUM_DELTA_WARN) : p.humMax;
    if (lastHum >= (humLim - hHum)) r |= R_HUM_HI;
  }

  // Gas alerts & gas fault only after MQ135 heater warm-up
  static unsigned long gasBadSinceMs = 0;
  if (gasWarmedUp() && gasCalibrated) {
    if (!validGas()) {
      if (gasBadSinceMs == 0) gasBadSinceMs = millis();
      if ((millis() - gasBadSinceMs) >= 10000UL) r |= R_SENSOR;
    } else {
      gasBadSinceMs = 0;
      float hCrit = (currentReasons & R_GAS_CRIT) ? 0.02f : 0.0f;
      float hWarn = (currentReasons & R_GAS_WARN) ? 0.02f : 0.0f;
      if (lastRatio < (p.ratioCrit + hCrit)) r |= R_GAS_CRIT;
      else if (lastRatio < (p.ratioWarn + hWarn)) r |= R_GAS_WARN;
      if (rateCount >= 5 && ratioDropPerMin > RATE_WARN_PER_MIN && lastRatio < 0.92f) r |= R_RATE;
    }
  } else {
    gasBadSinceMs = 0;
  }

  // Shelf-life consumption alerts
  float pct = consumedFrac * 100.0f;
  if (pct >= (float)cfg.shelfCritPct) r |= R_SHELF_CRIT;
  else if (pct >= (float)cfg.shelfWarnPct) r |= R_SHELF_WARN;

  return r;
}

AlertLevel levelFromReasons(uint16_t r) {
  bool gasAny  = r & (R_GAS_WARN | R_GAS_CRIT);
  bool climate = r & (R_TEMP_HI | R_HUM_HI);
  if (r & (R_GAS_CRIT | R_SHELF_CRIT | R_GAS_JUMP_CRIT | R_HUM_RISE_CRIT)) return ALERT_CRIT;
  if (sessionCalibrated) {
    if (!isnan(tempBase) && validDht() && fabsf(lastTemp - tempBase) >= TEMP_DELTA_CRIT) return ALERT_CRIT;
    if (!isnan(humBase) && validDht() && (lastHum - humBase) >= HUM_DELTA_CRIT) return ALERT_CRIT;
  }
  if (gasAny && climate) return ALERT_CRIT;
  if (r & (R_GAS_WARN | R_TEMP_HI | R_TEMP_LO | R_HUM_HI | R_SHELF_WARN | R_RATE | R_SENSOR | R_GAS_JUMP | R_HUM_RISE)) return ALERT_WARN;
  return ALERT_NONE;
}

bool hasFreshCloudDecision() {
  bool fresh = false;
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  fresh = cloudDec.valid &&
          cloudDec.cfgVersion == cfgVersion &&
          (millis() - cloudDec.receivedMs) < DECISION_TTL_MS;
  xSemaphoreGive(jsonMutex);
  return fresh;
}

void syncEffectiveAlert(AlertLevel newLocal) {
  AlertLevel oldEffective = currentAlert;
  localAlert = newLocal;
  // Alert strictly follows local sensors (cloud never raises or holds hardware alert)
  currentAlert = localAlert;

  if (currentAlert > oldEffective) {
    unsigned long nowMs = millis();
    alertDismissed = false;
    autoMuteDone = false;
    alertStartedMs = nowMs;
    if (currentAlert == ALERT_CRIT) alarmMuted = false;
    if (screenSleep) { screenSleep = false; u8g2.setPowerSave(0); }
    if (bootStage == STAGE_CROP_MENU) bootStage = STAGE_RUNNING;   // new alert closes the crop menu

    // ONE notification per incident (or per level escalation inside one incident)
    bool newEpisode = (episodeMaxLevel == ALERT_NONE) || ((nowMs - episodeLastActiveMs) > NOTIFY_REARM_MS);
    if (newEpisode) {
      alertEpisodeId++;
      episodeMaxLevel = currentAlert;
      notifyPending = true;
      eventTag = "alert_escalate";
    } else if (currentAlert > episodeMaxLevel) {
      episodeMaxLevel = currentAlert;
      notifyPending = true;
      eventTag = "alert_escalate";
    } else {
      eventTag = "alert_update";     // same incident re-triggering: no new notification
    }
    episodeLastActiveMs = nowMs;
    pushNow = true;
  } else if (currentAlert < oldEffective) {
    eventTag = (currentAlert == ALERT_NONE) ? "alert_clear" : "alert_reduce";
    if (currentAlert == ALERT_NONE) { alarmMuted = false; autoMuteDone = false; alertDismissed = false; alertStartedMs = 0; }
    pushNow = true;
  }
}

void acknowledgeAndClearAlert(CmdSrc src) {
  clearAlertState();
  activeAlertReasons = 0;
  alarmMuted = false;
  autoMuteDone = false;
  alertDismissed = false;
  alertStartedMs = 0;
  alertAckUntilMs = millis() + 15000UL;
  uiPage = 0;
  bootStage = STAGE_RUNNING;
  lastCtrlSrc = src;
  eventTag = "alert_ack";
  pushNow = true;
  showToast("ALERT CLEARED", "Back to normal", 1200);
}

void updateAlertState() {
  currentReasons = computeReasons();
  AlertLevel raw = levelFromReasons(currentReasons);
  if (alertAckUntilMs > 0 && !deadlineReached(alertAckUntilMs)) {
    raw = ALERT_NONE;
  } else {
    alertAckUntilMs = 0;
  }
  AlertLevel nextLocal = localAlert;
  if (raw > localAlert) {
    clearCnt = 0;
    uint8_t need = (raw == ALERT_CRIT) ? ESC_TICKS_CRIT : ESC_TICKS_WARN;
    if (++escCnt >= need) { escCnt = 0; nextLocal = raw; }
  } else if (raw < localAlert) {
    escCnt = 0;
    if (++clearCnt >= CLEAR_TICKS) { clearCnt = 0; nextLocal = raw; }
  } else {
    escCnt = clearCnt = 0;
  }
  syncEffectiveAlert(nextLocal);
  if (currentAlert == ALERT_NONE) activeAlertReasons = 0;
  else if (currentReasons != 0)   activeAlertReasons = currentReasons;

  unsigned long nowMs = millis();
  if (currentAlert != ALERT_NONE) {
    episodeLastActiveMs = nowMs;
  } else if (episodeMaxLevel != ALERT_NONE && (nowMs - episodeLastActiveMs) > NOTIFY_REARM_MS) {
    episodeMaxLevel = ALERT_NONE;     // incident over, next alert = new notification
  }

  // Auto-silence once (user can still unmute with BTN2 / app)
  unsigned long autoMuteMs = (currentAlert == ALERT_CRIT) ? AUTO_MUTE_CRIT_MS : AUTO_MUTE_WARN_MS;
  if (currentAlert != ALERT_NONE && !autoMuteDone && alertStartedMs > 0 &&
      (nowMs - alertStartedMs) >= autoMuteMs) {
    autoMuteDone = true;
    alarmMuted = true;
    muteSinceMs = nowMs;
    alertDismissed = true;
  }

  // Re-sound critical alarm if critical condition persists
  if (currentAlert == ALERT_CRIT && alarmMuted && muteSinceMs > 0 &&
      (nowMs - muteSinceMs) >= CRIT_RESOUND_MS) {
    alarmMuted = false;
    autoMuteDone = false;
    alertStartedMs = nowMs;
  }

  if (alarmMuted && currentAlert == ALERT_WARN && cfg.autoUnmuteMin > 0 &&
      muteSinceMs > 0 && (nowMs - muteSinceMs) > (unsigned long)cfg.autoUnmuteMin * 60000UL) {
    alarmMuted = false;
    autoMuteDone = false;
    alertStartedMs = nowMs;
  }
}

uint8_t computeLocalRiskPct() {
  if (!sessionCalibrated) return 0;
  if (!validDht() && !validGas()) return 0;
  if (currentAlert != ALERT_NONE && hasFreshCloudDecision()) {
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    uint8_t cp = cloudDec.riskPct;
    xSemaphoreGive(jsonMutex);
    return cp;
  }
  const Profile& p = profiles[currentProfileIdx];
  float r = consumedFrac * 40.0f + (validGas() ? gasSpoilFrac() * 55.0f : 0.0f);
  if (gasJumpFrac > 0.0f) r += fminf(40.0f, gasJumpFrac * 150.0f);
  if (humRise > 0.0f)     r += fminf(30.0f, humRise * 2.0f);
  if (validDht()) {
    float effMax = effTempMax(p);
    float effMin = effTempMin(p);
    if (lastTemp > effMax) r += fminf(45.0f, (lastTemp - effMax) * 10.0f);
    if (lastTemp < effMin) r += fminf(40.0f, (effMin - lastTemp) * 10.0f);
    float humLimR = !isnan(humBase) ? (humBase + HUM_DELTA_WARN) : p.humMax;
    if (lastHum >= humLimR) r += 20.0f;
  }
  if (currentAlert == ALERT_CRIT && r < 75.0f) r = 80.0f;
  if (currentAlert == ALERT_WARN && r < 35.0f) r = 45.0f;
  return (uint8_t)constrain((int)roundf(r), 2, 100);
}

void getLocalMessages(char* msg, size_t n1, char* msg2, size_t n2) {
  if (currentAlert == ALERT_NONE) {
    char dur[14];
    fmtDuration(remainingH, dur, sizeof(dur));
    strlcpy(msg, "ALL GOOD", n1);
    if (!sessionCalibrated) strlcpy(msg2, "Hold BTN2: Calib", n2);
    else snprintf(msg2, n2, "Max ~%s", dur);
    return;
  }
  uint16_t r = currentReasons ? currentReasons : activeAlertReasons;
  if (r & R_GAS_CRIT)            { strlcpy(msg, "SPOILING!", n1);      strlcpy(msg2, "Check cargo now", n2); }
  else if (r & R_GAS_JUMP_CRIT)  { strlcpy(msg, "GAS SPIKE!", n1);     strlcpy(msg2, "Ventilate & check", n2); }
  else if (r & R_HUM_RISE_CRIT)  { strlcpy(msg, "HUMID SPIKE!", n1);   strlcpy(msg2, "Add ventilation", n2); }
  else if (r & R_SHELF_CRIT)     { strlcpy(msg, "LIFE ENDING", n1);    strlcpy(msg2, "Sell or use now", n2); }
  else if (r & R_GAS_WARN)       { strlcpy(msg, "EARLY SPOILAGE", n1); strlcpy(msg2, "Inspect cargo", n2); }
  else if (r & R_GAS_JUMP)       { strlcpy(msg, "GAS RISING", n1);     strlcpy(msg2, "Check air & cargo", n2); }
  else if (r & R_RATE)           { strlcpy(msg, "GAS RISING", n1);     strlcpy(msg2, "Inspect soon", n2); }
  else if (r & R_HUM_RISE)       { strlcpy(msg, "HUMID RISING", n1);   strlcpy(msg2, "Check ventilation", n2); }
  else if (r & R_TEMP_HI)        { strlcpy(msg, "TOO HOT", n1);        strlcpy(msg2, "Cool the cargo", n2); }
  else if (r & R_TEMP_LO)        { strlcpy(msg, "TOO COLD", n1);       strlcpy(msg2, "Chill damage risk", n2); }
  else if (r & R_HUM_HI)         { strlcpy(msg, "TOO HUMID", n1);      strlcpy(msg2, "Add ventilation", n2); }
  else if (r & R_SHELF_WARN)     { strlcpy(msg, "LIFE LOW", n1);       strlcpy(msg2, "Plan to sell soon", n2); }
  else if (r & R_SENSOR)         { strlcpy(msg, "SENSOR ERROR", n1);   strlcpy(msg2, "Check wiring", n2); }
  else {
    char dur[14];
    fmtDuration(remainingH, dur, sizeof(dur));
    strlcpy(msg, "ALL GOOD", n1);
    if (!sessionCalibrated) strlcpy(msg2, "Hold BTN2: Calib", n2);
    else snprintf(msg2, n2, "Max ~%s", dur);
  }
}

void getActiveMessages(char* msg, size_t n1, char* msg2, size_t n2) {
  if (currentAlert != ALERT_NONE && hasFreshCloudDecision()) {
    char cMsg[16], cMsg2[20];
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    strlcpy(cMsg, cloudDec.msg, sizeof(cMsg));
    strlcpy(cMsg2, cloudDec.msg2, sizeof(cMsg2));
    xSemaphoreGive(jsonMutex);
    if (cMsg[0] && strcmp(cMsg, "ALL GOOD") != 0 && strcmp(cMsg, "WARMING UP") != 0 && strcmp(cMsg, "AWAITING CAL") != 0) {
      strlcpy(msg, cMsg, n1);
      strlcpy(msg2, cMsg2[0] ? cMsg2 : "Check AgriGuard", n2);
      return;
    }
  }
  getLocalMessages(msg, n1, msg2, n2);
}

// ======================================================================
//  LED / BUZZER OUTPUTS  (run by outputTask every 10 ms, independent of loop())
// ======================================================================
void updateOutputs() {
  unsigned long now = millis();
  bool red = false, yel = false, grn = false, buz = false;

  if (testActive && !deadlineReached(testUntil)) {
    red = ((now / 100) % 2 == 0); yel = ((now / 100) % 2 == 1); grn = true;
    buz = ((now % 400) < 150);
  } else {
    testActive = false;
    if (!calActive) {
      AlertLevel lvl = currentAlert;
      unsigned long t = (alertStartedMs > 0) ? (now - alertStartedMs) : now;
      switch (lvl) {
        case ALERT_NONE:
          grn = (gasConfidence < 0.80f) ? ((now / 900) % 2 == 0) : true;
          break;
        case ALERT_WARN:
          red = ((now / 300) % 2 == 0);          // clearly visible 1.7 Hz blink
          yel = true;
          if (!alarmMuted && cfg.buzzerEnabled) {
            if (t < 3000) buz = ((t % 1000) < 200);   // 3 beeps right away
            else          buz = ((t % 5000) < 150);   // reminder chirp
          }
          break;
        case ALERT_CRIT:
          red = ((now / 125) % 2 == 0);          // fast 4 Hz blink
          yel = !red;
          if (!alarmMuted && cfg.buzzerEnabled) {
            unsigned long c = now % 500;
            buz = (c < 120) || (c >= 200 && c < 320);
          }
          break;
      }
    }
  }
  if (beepActive) {
    if (deadlineReached(beepUntil)) beepActive = false; else buz = true;
  }
  ledWrite(LED_RED_PIN, red);
  ledWrite(LED_YEL_PIN, yel);
  ledWrite(LED_GRN_PIN, grn);
  buzWrite(buz);
}

void outputTask(void*) {
  for (;;) {
    updateOutputs();
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

void ledSelfTest() {
  ledWrite(LED_RED_PIN, true);  delay(120); ledWrite(LED_RED_PIN, false);
  ledWrite(LED_YEL_PIN, true);  delay(120); ledWrite(LED_YEL_PIN, false);
  ledWrite(LED_GRN_PIN, true);  delay(120); ledWrite(LED_GRN_PIN, false);
  buzWrite(true); delay(60); buzWrite(false);
}

// ======================================================================
//  DECLUTTERED UI (128x64 OLED: 2 Pages + Auto Alert Takeover)
// ======================================================================
void showToast(const char* title, const char* sub, unsigned long ms = 1400) {
  if (screenSleep) { screenSleep = false; u8g2.setPowerSave(0); }
  strlcpy(toastTitle, title, sizeof(toastTitle));
  strlcpy(toastSub, sub, sizeof(toastSub));
  toastActive = true;
  toastUntil = millis() + ms;
  markActivity();
}

void drawCentered(int y, const char* s) {
  int w = u8g2.getStrWidth(s);
  u8g2.drawStr((128 - w) / 2, y, s);
}

void drawWifiIcon(int x) {
  if (WiFi.status() == WL_CONNECTED) {
    int rssi = WiFi.RSSI();
    int bars = rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1;
    for (int i = 0; i < 4; i++) {
      int h = 2 + i * 2;
      if (i < bars) u8g2.drawBox(x + i * 3, 10 - h, 2, h);
      else u8g2.drawPixel(x + i * 3, 9);
    }
  } else {
    u8g2.drawLine(x + 1, 2, x + 7, 8);
    u8g2.drawLine(x + 1, 8, x + 7, 2);
  }
}

void drawHeader() {
  const Profile& p = profiles[currentProfileIdx];
  char hdr[16], timeStr[8] = "--:--";
  if (targetStorageDays > 0) snprintf(hdr, sizeof(hdr), "%s %ud", p.code, (unsigned)targetStorageDays);
  else strlcpy(hdr, p.code, sizeof(hdr));

  time_t nowT = time(nullptr);
  if (nowT > 1700000000) {
    struct tm tmNow;
    localtime_r(&nowT, &tmNow);
    snprintf(timeStr, sizeof(timeStr), "%02d:%02d", tmNow.tm_hour, tmNow.tm_min);
  }

  u8g2.setDrawColor(1);
  u8g2.drawBox(0, 0, 128, 11);
  u8g2.setDrawColor(0);
  u8g2.setFont(u8g2_font_5x7_tf);
  u8g2.drawStr(2, 8, hdr);
  drawWifiIcon(52);
  u8g2.setFont(u8g2_font_5x7_tf);
  // Cloud 'C' indicator (solid box = Render connected)
  if (wsCloudConnected || backendState == 1) {
    u8g2.setDrawColor(0); u8g2.drawBox(66, 1, 7, 9);
    u8g2.setDrawColor(1); u8g2.drawStr(67, 8, "C");
  } else {
    u8g2.setDrawColor(0); u8g2.drawStr(67, 8, "C");
  }
  // App 'A' indicator (solid box = Mobile App connected)
  if (wsServer.connectedClients() > 0 || appOnlineBackend) {
    u8g2.setDrawColor(0); u8g2.drawBox(75, 1, 7, 9);
    u8g2.setDrawColor(1); u8g2.drawStr(76, 8, "A");
  } else {
    u8g2.setDrawColor(0); u8g2.drawStr(76, 8, "A");
  }
  u8g2.setDrawColor(0);
  if (alarmMuted && currentAlert != ALERT_NONE) {
    u8g2.drawStr(85, 8, "M");
  }
  int tw = u8g2.getStrWidth(timeStr);
  u8g2.drawStr(126 - tw, 8, timeStr);
  u8g2.setDrawColor(1);
}

void drawPageHome() {
  char buf[28], msg[16], msg2[20];
  const Profile& p = profiles[currentProfileIdx];
  drawHeader();

  // State word + Risk Score (cleanly separated from remaining time)
  uint8_t riskPct = computeLocalRiskPct();
  char stateBuf[16];
  if (!sessionCalibrated) {
    if (currentAlert != ALERT_NONE) strlcpy(stateBuf, "ALERT!", sizeof(stateBuf));
    else if (calWaitWarmup || !gasWarmedUp()) snprintf(stateBuf, sizeof(stateBuf), "WARM %lus", (unsigned long)warmupRemainingS());
    else strlcpy(stateBuf, "NOT CAL", sizeof(stateBuf));
  } else if (currentAlert == ALERT_CRIT) snprintf(stateBuf, sizeof(stateBuf), "CRIT %u%%", (unsigned)riskPct);
  else if (currentAlert == ALERT_WARN) snprintf(stateBuf, sizeof(stateBuf), "WARN %u%%", (unsigned)riskPct);
  else snprintf(stateBuf, sizeof(stateBuf), "SAFE %u%%", (unsigned)riskPct);

  u8g2.setFont(u8g2_font_6x10_tf);
  int sw = u8g2.getStrWidth(stateBuf) + 4;
  if (currentAlert == ALERT_CRIT && ((millis() / 250) % 2 == 0)) {
    u8g2.drawBox(2, 13, sw, 11);
    u8g2.setDrawColor(0);
    u8g2.drawStr(4, 22, stateBuf);
    u8g2.setDrawColor(1);
  } else if (currentAlert == ALERT_WARN) {
    u8g2.drawBox(2, 13, sw, 11);
    u8g2.setDrawColor(0);
    u8g2.drawStr(4, 22, stateBuf);
    u8g2.setDrawColor(1);
  } else {
    u8g2.drawStr(2, 22, stateBuf);
  }

  // Remaining time (7x13B fits cleanly without overlapping stateBuf)
  char dur[14];
  if (sessionCalibrated) fmtDuration(remainingH, dur, sizeof(dur));
  else strlcpy(dur, "--", sizeof(dur));
  u8g2.setFont(u8g2_font_7x13B_tf);
  int w = u8g2.getStrWidth(dur);
  u8g2.drawStr(126 - w, 23, dur);

  // Row of 3 mini metrics (inverted only if out of range)
  bool ok = validDht();
  float effMax = effTempMax(p);
  float effMin = effTempMin(p);
  bool tBad = sessionCalibrated && ok && (lastTemp > effMax || lastTemp < effMin);
  float humLim = !isnan(humBase) ? (humBase + HUM_DELTA_WARN) : p.humMax;
  bool hBad = ok && ((sessionCalibrated && lastHum >= humLim) || (currentReasons & (R_HUM_RISE | R_HUM_RISE_CRIT)));
  bool gBad = gasWarmedUp() && ((gasCalibrated && lastRatio < p.ratioWarn) || (currentReasons & (R_GAS_JUMP | R_GAS_JUMP_CRIT)));

  u8g2.setFont(u8g2_font_5x7_tf);
  if (ok) snprintf(buf, sizeof(buf), "T %.1fC", lastTemp); else strlcpy(buf, "T --.-", sizeof(buf));
  if (tBad) { u8g2.drawBox(1, 29, 41, 11); u8g2.setDrawColor(0); }
  u8g2.drawStr(3, 38, buf);
  u8g2.setDrawColor(1);

  if (ok) snprintf(buf, sizeof(buf), "H %.0f%%", lastHum); else strlcpy(buf, "H --%", sizeof(buf));
  if (hBad) { u8g2.drawBox(44, 29, 36, 11); u8g2.setDrawColor(0); }
  u8g2.drawStr(46, 38, buf);
  u8g2.setDrawColor(1);

  const char* gTxt = gBad ? "GAS !" : (!gasCalibrated ? "GAS OFF" : (gasConfidence < 0.80f ? "GAS ~" : "GAS OK"));
  if (gBad) { u8g2.drawBox(82, 29, 45, 11); u8g2.setDrawColor(0); }
  u8g2.drawStr(84, 38, gTxt);
  u8g2.setDrawColor(1);

  // Bottom advice or thin blinking alert strip if dismissed
  if (currentAlert != ALERT_NONE && alertDismissed) {
    bool blink = ((millis() / 250) % 2) == 0;
    if (blink) {
      u8g2.drawBox(0, 53, 128, 11);
      u8g2.setDrawColor(0);
    }
    getActiveMessages(msg, sizeof(msg), msg2, sizeof(msg2));
    u8g2.setFont(u8g2_font_5x7_tf);
    drawCentered(61, msg);
    u8g2.setDrawColor(1);
  } else {
    u8g2.drawHLine(2, 44, 124);
    getActiveMessages(msg, sizeof(msg), msg2, sizeof(msg2));
    u8g2.setFont(u8g2_font_6x10_tf);
    if (calWaitWarmup && !sessionCalibrated) {
      char wbuf[24];
      snprintf(wbuf, sizeof(wbuf), "Warmup %lus (1:Exit)", (unsigned long)warmupRemainingS());
      drawCentered(58, wbuf);
    } else if (!sessionCalibrated) {
      drawCentered(58, "Hold BTN2 to Calib");
    } else if (currentAlert == ALERT_NONE && !isnan(tempBase)) {
      char gdur[12], nbuf[28];
      fmtDuration(estGoodH, gdur, sizeof(gdur));
      snprintf(nbuf, sizeof(nbuf), "Normal %.0fC: %s", tempBase, gdur);
      drawCentered(58, nbuf);
    } else {
      drawCentered(58, msg2);
    }
  }
}

void drawPageDetail() {
  char buf[30];
  drawHeader();
  u8g2.setFont(u8g2_font_5x7_tf);
  if (validDht()) {
    snprintf(buf, sizeof(buf), "T:%.1f H:%.0f%% D:%.1f", lastTemp, lastHum, lastDewPt);
  } else {
    strlcpy(buf, "T:--.- H:--%  ERR", sizeof(buf));
  }
  u8g2.drawStr(2, 20, buf);

  snprintf(buf, sizeof(buf), "R:%.2f NH3:%.0f Used:%u%%", lastRatio, lastNh3, (unsigned)(consumedFrac * 100.0f + 0.5f));
  u8g2.drawStr(2, 29, buf);

  bool wOk = (WiFi.status() == WL_CONNECTED);
  bool cOk = (wsCloudConnected || backendState == 1);
  bool aOk = (wsServer.connectedClients() > 0 || appOnlineBackend);
  if (wOk) snprintf(buf, sizeof(buf), "W:OK C:%s A:%s", cOk ? "OK" : "NO", aOk ? "ON" : "--");
  else     snprintf(buf, sizeof(buf), "AP:%s (123)", apName);
  u8g2.drawStr(2, 38, buf);

  // Tiny ratio sparkline
  u8g2.drawFrame(2, 41, 124, 21);
  int x0 = 124 - (trendCount * 2);
  if (x0 < 4) x0 = 4;
  for (int i = 1; i < trendCount; i++) {
    int ya = 60 - (trend[i - 1] * 17) / 100;
    int yb = 60 - (trend[i] * 17) / 100;
    u8g2.drawLine(x0 + (i - 1) * 2, ya, x0 + i * 2, yb);
  }
}

void drawAlertIcon(int x, int y, bool inverted) {
  uint16_t r = currentReasons ? currentReasons : activeAlertReasons;
  if (r & (R_TEMP_HI | R_TEMP_LO)) {
    u8g2.drawFrame(x + 4, y + 1, 5, 11);
    u8g2.drawDisc(x + 6, y + 13, 3);
  } else if (r & (R_HUM_HI | R_HUM_RISE | R_HUM_RISE_CRIT)) {
    u8g2.drawTriangle(x + 6, y + 1, x + 2, y + 10, x + 10, y + 10);
    u8g2.drawDisc(x + 6, y + 11, 4);
  } else {
    u8g2.drawTriangle(x + 7, y + 1, x + 1, y + 14, x + 13, y + 14);
    u8g2.setDrawColor(inverted ? 1 : 0);
    u8g2.drawBox(x + 6, y + 5, 2, 4);
    u8g2.drawBox(x + 6, y + 11, 2, 2);
    u8g2.setDrawColor(inverted ? 0 : 1);
  }
}

void drawAlertScreen() {
  char msg[16], msg2[20], dur[14], foot[28];
  getActiveMessages(msg, sizeof(msg), msg2, sizeof(msg2));
  fmtDuration(remainingH, dur, sizeof(dur));
  const Profile& p = profiles[currentProfileIdx];

  bool invert = (currentAlert == ALERT_CRIT) && (((millis() / 200) % 2) == 0);
  if (invert) {
    u8g2.setDrawColor(1);
    u8g2.drawBox(0, 0, 128, 64);
    u8g2.setDrawColor(0);
  } else {
    u8g2.setDrawColor(1);
  }

  drawAlertIcon(3, 4, invert);
  u8g2.setFont(u8g2_font_7x13B_tf);
  u8g2.drawStr(21, 17, msg);

  u8g2.setFont(u8g2_font_6x10_tf);
  drawCentered(35, msg2);

  u8g2.drawHLine(4, 45, 120);
  u8g2.setFont(u8g2_font_5x7_tf);
  if (sessionCalibrated) snprintf(foot, sizeof(foot), "%s  LEFT %s", p.code, dur);
  else                   snprintf(foot, sizeof(foot), "%s  NOT CALIBRATED", p.code);
  drawCentered(57, foot);
  u8g2.setDrawColor(1);
}

void drawCalibration() {
  char buf[24];
  uint8_t pct = (calStep * 100) / CAL_STEPS;
  u8g2.setFont(u8g2_font_6x10_tf);
  drawCentered(15, "GAS+TEMP CALIB");
  u8g2.drawStr(6, 28, "Keep in fresh air...");
  u8g2.drawFrame(6, 36, 116, 12);
  int fillW = (112 * pct) / 100;
  if (fillW > 0) u8g2.drawBox(8, 38, fillW, 8);
  snprintf(buf, sizeof(buf), "Measuring: %u%%", (unsigned)pct);
  u8g2.drawStr(6, 61, buf);
}

void drawToast() {
  u8g2.setDrawColor(0); u8g2.drawBox(4, 14, 120, 38);
  u8g2.setDrawColor(1); u8g2.drawFrame(4, 14, 120, 38); u8g2.drawFrame(6, 16, 116, 34);
  u8g2.setFont(u8g2_font_6x10_tf);
  drawCentered(31, toastTitle);
  drawCentered(44, toastSub);
}

void drawBootCropMenu() {
  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawBox(0, 0, 128, 12);
  u8g2.setDrawColor(0);
  drawCentered(9, "SELECT CROP TYPE");
  u8g2.setDrawColor(1);
  for (uint8_t i = 0; i < MAX_PROFILES; i++) {
    int y = 22 + i * 9;
    if (i == menuSel) {
      u8g2.drawBox(4, y - 7, 120, 9);
      u8g2.setDrawColor(0);
      u8g2.drawStr(8, y, profiles[i].name);
      u8g2.drawStr(100, y, "OK>");
      u8g2.setDrawColor(1);
    } else {
      u8g2.drawStr(8, y, profiles[i].name);
    }
  }
  u8g2.setFont(u8g2_font_5x7_tf);
  drawCentered(63, "1:Next  2:OK  3:Exit");
}

void drawBootCalibPrompt() {
  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawBox(0, 0, 128, 12);
  u8g2.setDrawColor(0);
  drawCentered(9, profiles[currentProfileIdx].name);
  u8g2.setDrawColor(1);
  drawCentered(27, "CALIBRATE ROOM T&GAS");
  drawCentered(41, "Press/Hold BTN2");
  u8g2.setFont(u8g2_font_5x7_tf);
  drawCentered(57, "BTN1: Skip to Monitor");
}

// 36x36 crisp AgriGuard Shield + Leaf XBM (LSB-first)
static const unsigned char AGRI_LOGO_XBM[] U8X8_PROGMEM = {
  0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0xff, 0xff, 0x1f, 0x00, 0xc0, 0xff, 0xff, 0x3f, 0x00, 0xe0, 0xff, 0xff, 0x7f, 0x00,
  0xf8, 0x01, 0x00, 0xf8, 0x01, 0xf8, 0x00, 0x00, 0xf0, 0x01, 0x78, 0x00, 0x00, 0xe0, 0x01, 0x38, 0x00, 0x00, 0xc0, 0x01,
  0x38, 0x00, 0x00, 0xc0, 0x01, 0x38, 0xf0, 0x03, 0xc0, 0x01, 0x38, 0xf8, 0x0f, 0xc0, 0x01, 0x38, 0xd8, 0x1f, 0xc0, 0x01,
  0x38, 0x18, 0x3f, 0xc0, 0x01, 0x38, 0x78, 0x7e, 0xc0, 0x01, 0x38, 0xf8, 0xfc, 0xc0, 0x01, 0x30, 0xf0, 0xf9, 0xc0, 0x00,
  0x70, 0xf0, 0xf3, 0xe1, 0x00, 0x60, 0xe0, 0xe7, 0x61, 0x00, 0xe0, 0xc0, 0x8f, 0x71, 0x00, 0xc0, 0x81, 0xbf, 0x39, 0x00,
  0x80, 0x01, 0xff, 0x19, 0x00, 0x80, 0x03, 0xfc, 0x1c, 0x00, 0x00, 0x07, 0x00, 0x0e, 0x00, 0x00, 0x06, 0x00, 0x06, 0x00,
  0x00, 0x0c, 0x00, 0x03, 0x00, 0x00, 0x1c, 0x80, 0x03, 0x00, 0x00, 0x18, 0x80, 0x01, 0x00, 0x00, 0x30, 0xc0, 0x00, 0x00,
  0x00, 0x60, 0x60, 0x00, 0x00, 0x00, 0xc0, 0x30, 0x00, 0x00, 0x00, 0xc0, 0x39, 0x00, 0x00, 0x00, 0x80, 0x1f, 0x00, 0x00,
  0x00, 0x00, 0x0f, 0x00, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
};

void drawLogoScreen() {
  u8g2.setDrawColor(1);
  u8g2.drawXBM(46, 3, 36, 36, AGRI_LOGO_XBM);
  u8g2.setFont(u8g2_font_7x13B_tf);
  drawCentered(52, "Agri_Guard");
}

void showLogoSplash(unsigned long ms) {
  logoSplashUntil = millis() + ms;
}

void renderUI() {
  if (screenSleep) return;
  if (toastActive && deadlineReached(toastUntil)) toastActive = false;
  if (bootStage != STAGE_RUNNING && logoSplashUntil == 0 && (millis() - bootStageMs) > 25000UL) {
    bootStage = STAGE_RUNNING;
  }
  u8g2.clearBuffer();
  if (logoSplashUntil > 0 && !deadlineReached(logoSplashUntil)) {
    drawLogoScreen();
  } else {
    logoSplashUntil = 0;
    if (calActive) {
      drawCalibration();
    } else if (bootStage == STAGE_CROP_MENU) {
      drawBootCropMenu();
    } else if (bootStage == STAGE_CALIB_PROMPT) {
      drawBootCalibPrompt();
    } else if (currentAlert != ALERT_NONE && !alertDismissed) {
      drawAlertScreen();
    } else if (uiPage == 0) {
      drawPageHome();
    } else {
      drawPageDetail();
    }
    if (toastActive) drawToast();
  }
  u8g2.sendBuffer();
}

// ======================================================================
//  CONTROL ACTIONS
// ======================================================================
void resetSessionPeaks() {
  minRatioSession = lastRatio;
  maxTempSession  = isnan(lastTemp) ? -99.0f : lastTemp;
  maxHumSession   = isnan(lastHum) ? 0.0f : lastHum;
}

void resetBatch() {
  consumedFrac = 0.0f; batchSec = 0.0f; remainingH = 999.0f;
  resetSessionPeaks();
  sessionId++;
  { time_t nt = time(nullptr); sessionStartTs = (nt > 1700000000) ? (uint32_t)nt : 0; }
  saveBatch();
}

void setProfile(uint8_t idx, CmdSrc src) {
  if (idx >= MAX_PROFILES) return;
  lastCtrlSrc = src;
  if (idx == currentProfileIdx) return;
  currentProfileIdx = idx;
  cfgVersion++;
  sessionCalibrated = false;
  gasCalibrated = false;
  tempBase = NAN;
  humBase = NAN;
  tempBandC = TEMP_DELTA_WARN;
  resetBatch();
  clearAlertState();
  alertStartedMs = 0; alarmMuted = false; alertDismissed = false;
  cloudDec.valid = false;
  saveBatch();
  saveSettings();
  bootStage = STAGE_CALIB_PROMPT;
  bootStageMs = millis();
  if (src == SRC_MANUAL) showLogoSplash(900);
  else showToast("CROP CHANGED", profiles[currentProfileIdx].name, 1800);
  eventTag = "profile_change";
  pushNow = true;
}

void startCalibration(CmdSrc src, bool force = false, bool gasOnly = false) {
  if (calActive) return;
  if (!validDht()) {
    calWaitWarmup = false;   // stop the auto-retry loop
    gasAutoCalOnly = false;
    showToast("CALIB FAILED", "Check DHT11 wiring");
    return;
  }
  if (!gasOnly && !force && !gasWarmedUp()) {
    // Still run the 10-step calibration UI (~1.2s) so the user sees progress,
    // calibrate Temp+Hum immediately, and queue gas baseline capture after warm-up.
    calWaitWarmup = true;
    calWaitSrc = src;
  } else {
    calWaitWarmup = false;
  }
  calForceThisRun = force;
  gasAutoCalOnly = gasOnly;
  bootStage = STAGE_RUNNING;
  lastCtrlSrc = src;
  calActive = true; calStep = 0; calSum = 0; calMinRs = 1e9f; calMaxRs = 0.0f; calNextMs = millis();
  alarmMuted = false;
  if (screenSleep) { screenSleep = false; u8g2.setPowerSave(0); }
  markActivity();
}

void calibrationTick() {
  if (!calActive || !deadlineReached(calNextMs)) return;
  calNextMs = millis() + 120;
  float r = correctedRs(readAdcVolts() * ADC_DIVIDER_RATIO);
  if (r < calMinRs) calMinRs = r;
  if (r > calMaxRs) calMaxRs = r;
  calSum += r;
  calStep++;
  if (calStep < CAL_STEPS) return;

  calActive = false;
  bool wasGasOnly = gasAutoCalOnly;
  bool wasForce = calForceThisRun;
  gasAutoCalOnly = false;
  calForceThisRun = false;
  if (!validDht()) {
    showToast("CALIB FAILED", "Check DHT11 wiring");
    return;
  }

  // If MQ135 is still warming up and not forced, finish Temp+Hum session calibration now
  // and keep gasCalibrated=false until warm-up completes (no false gas alerts).
  if (!wasForce && !gasWarmedUp()) {
    tempBase = lastTemp;
    humBase = lastHum;
    tempBandC = TEMP_DELTA_WARN;
    sessionCalibrated = true;
    gasCalibrated = false;
    clearAlertState();
    resetBatch();
    shelfTick(0.0f);
    estGoodH = remainingH;
    saveSettings();
    char gdur[12], msg[24];
    fmtDuration(estGoodH, gdur, sizeof(gdur));
    snprintf(msg, sizeof(msg), "Normal %.0fC: %s", tempBase, gdur);
    showToast("NEW SESSION", msg, 3500);
    eventTag = "calibrated";
    pushNow = true;
    return;
  }

  float base = calSum / (float)CAL_STEPS;
  if (base > CAL_MAX_BASE_KOHM) {
    showToast("MQ135 TOO WEAK", "Power MQ135 from 5V");
    return;
  }
  if (base < 5.0f) {
    showToast("CALIBRATION FAILED", "Check MQ135 wiring");
    return;
  }
  if ((calMaxRs - calMinRs) / base > 0.25f) {
    showToast("UNSTABLE GAS", "Hold air still & retry");
    return;
  }
  rsCleanAir = base;
  rsCalibratedRef = base;
  emaRs = base;
  lastRs = base;
  lastRatio = 1.0f;
  gasSlow = -1.0f; gasJumpFrac = 0.0f;       // sudden-change baseline restarts from clean air
  gasCalibrated = true;
  bufferFilled = false; bufferIndex = 0;
  rateCount = 0; ratioDropPerMin = 0; trendCount = 0;
  if (wasGasOnly && sessionCalibrated) {
    saveSettings();
    showToast("GAS SENSOR READY", "Full monitoring on", 2500);
    eventTag = "gas_calibrated";
    pushNow = true;
    return;
  }
  tempBase = lastTemp;
  humBase = lastHum;
  tempBandC = TEMP_DELTA_WARN;
  sessionCalibrated = true;
  clearAlertState();
  resetBatch();
  shelfTick(0.0f);
  estGoodH = remainingH;
  saveSettings();
  char gdur[12], msg[24];
  fmtDuration(estGoodH, gdur, sizeof(gdur));
  snprintf(msg, sizeof(msg), "Normal %.0fC: %s", tempBase, gdur);
  showToast("NEW SESSION", msg, 4500);
  eventTag = "calibrated";
  pushNow = true;
}

// ======================================================================
//  COMMAND PROCESSOR (JSON + cmd_id acks)
// ======================================================================
bool keyOk(const char* provided) {
  if (cfg.deviceKey[0] == 0) return true;
  return provided != nullptr && strcmp(provided, cfg.deviceKey) == 0;
}

bool execCommand(JsonObject o, CmdSrc src, String& err) {
  const char* cmd = o["cmd"] | "";
  lastCtrlSrc = src;
  markActivity();

  if (!strcmp(cmd, "set_profile")) {
    if (!o["idx"].is<int>()) { err = "idx required"; return false; }
    int idx = o["idx"];
    if (idx < 0 || idx >= MAX_PROFILES) { err = "idx out of range"; return false; }
    setProfile((uint8_t)idx, src);
    return true;
  }
  if (!strcmp(cmd, "set_profile_config")) {
    int idx = o["idx"] | -1;
    if (idx < 0 || idx >= MAX_PROFILES) { err = "idx out of range"; return false; }
    Profile np = profiles[idx];
    if (o["code"].is<const char*>())       strlcpy(np.code, o["code"].as<const char*>(), sizeof(np.code));
    if (o["name"].is<const char*>())       strlcpy(np.name, o["name"].as<const char*>(), sizeof(np.name));
    if (!o["ratio_warn"].isNull())  np.ratioWarn = o["ratio_warn"].as<float>();
    if (!o["ratio_crit"].isNull())  np.ratioCrit = o["ratio_crit"].as<float>();
    if (!o["temp_max"].isNull())    np.tempMax   = o["temp_max"].as<float>();
    if (!o["temp_min"].isNull())    np.tempMin   = o["temp_min"].as<float>();
    if (!o["hum_max"].isNull())     np.humMax    = o["hum_max"].as<float>();
    if (!o["shelf_ref_h"].isNull()) np.shelfRefH = o["shelf_ref_h"].as<float>();
    if (!o["q10"].isNull())         np.q10       = o["q10"].as<float>();
    if (!profileValid(np)) { err = "invalid values"; return false; }
    profiles[idx] = np;
    cfgVersion++;
    saveProfiles();
    showToast("PROFILE UPDATED", np.name);
    eventTag = "profile_edit";
    return true;
  }
  if (!strcmp(cmd, "reset_profiles")) {
    memcpy(profiles, DEFAULT_PROFILES, sizeof(profiles));
    cfgVersion++;
    saveProfiles();
    showToast("PROFILES RESET", "Defaults restored");
    return true;
  }
  if (!strcmp(cmd, "get_profiles")) { profilesRequested = true; return true; }
  if (!strcmp(cmd, "ack_alert") || !strcmp(cmd, "dismiss_alert")) {
    acknowledgeAndClearAlert(src);
    return true;
  }
  if (!strcmp(cmd, "mute")) {
    bool v = o["value"] | true;
    alarmMuted = v;
    if (v) { muteSinceMs = millis(); autoMuteDone = true; alertDismissed = true; }
    else   { autoMuteDone = true; }   // stay unmuted; don't auto-mute again
    showToast(v ? "ALARM MUTED" : "ALARM UNMUTED", "From app");
    return true;
  }
  if (!strcmp(cmd, "calibrate")) {
    startCalibration(src, o["force"] | false);
    if (!calActive && !calWaitWarmup) { err = "calibration refused"; return false; }
    return true;
  }
  if (!strcmp(cmd, "new_batch"))   { resetBatch(); showToast("NEW SESSION", "Shelf-life reset"); eventTag = "new_batch"; return true; }
  if (!strcmp(cmd, "reset_peaks")) { resetSessionPeaks(); showToast("SESSION RESET", "Peaks cleared"); return true; }
  if (!strcmp(cmd, "lock"))        { cfg.lockManual = o["value"] | true; cfgVersion++; saveSettings(); showToast(cfg.lockManual ? "BUTTONS LOCKED" : "BUTTONS UNLOCKED", "Set from app"); return true; }
  if (!strcmp(cmd, "screen")) {
    bool on = o["value"] | true;
    screenSleep = !on;
    u8g2.setPowerSave(screenSleep ? 1 : 0);
    return true;
  }
  if (!strcmp(cmd, "page")) {
    int pg = o["value"] | 0;
    if (pg < 0 || pg >= TOTAL_PAGES) { err = "page out of range"; return false; }
    uiPage = (uint8_t)pg;
    return true;
  }
  if (!strcmp(cmd, "start_session")) {
    int idx = o["idx"] | (int)currentProfileIdx;
    if (idx >= 0 && idx < MAX_PROFILES) currentProfileIdx = (uint8_t)idx;
    targetStorageDays = o["target_days"] | 0;
    storageModeActive = (targetStorageDays > 0);
    bool reqCalib = o["require_calibration"] | true;
    if (reqCalib) {
      tempBase = NAN; humBase = NAN;
      sessionCalibrated = false; gasCalibrated = false;
      tempBandC = TEMP_DELTA_WARN;
    } else if (!o["target_temp"].isNull()) {
      tempBase = o["target_temp"].as<float>();
      float bc = o["band_c"] | 2.5f;
      tempBandC = constrain(bc, 1.0f, 15.0f);
      humBase = validDht() ? lastHum : NAN;
      sessionCalibrated = true;   // gas stays OFF until a real calibration
    }
    cfgVersion++;
    resetBatch();
    if (sessionCalibrated) { shelfTick(0.0f); estGoodH = remainingH; }
    clearAlertState();
    cloudDec.valid = false;
    saveSettings();
    char sub[24];
    if (reqCalib) strlcpy(sub, "Hold BTN2 to Calib", sizeof(sub));
    else snprintf(sub, sizeof(sub), "%s %ud", profiles[currentProfileIdx].code, (unsigned)targetStorageDays);
    showToast("SESSION STARTED", sub);
    eventTag = "session_start";
    return true;
  }
  if (!strcmp(cmd, "set_storage_mode")) {
    bool en = o["enable"] | true;
    storageModeActive = en;
    targetStorageDays = o["target_days"] | 0;
    if (en && !o["target_temp"].isNull()) {
      tempBase = o["target_temp"].as<float>();
      float bc = o["band_c"] | 2.0f;
      tempBandC = constrain(bc, 1.0f, 15.0f);
      humBase = validDht() ? lastHum : NAN;
      sessionCalibrated = true;   // gas stays OFF until a real calibration
      if (!o["hum_max"].isNull()) profiles[currentProfileIdx].humMax = o["hum_max"].as<float>();
      if (!o["ratio_warn"].isNull()) profiles[currentProfileIdx].ratioWarn = o["ratio_warn"].as<float>();
      if (!o["ratio_crit"].isNull()) profiles[currentProfileIdx].ratioCrit = o["ratio_crit"].as<float>();
      saveProfiles();
    } else if (!en) {
      tempBase = NAN; humBase = NAN;
      sessionCalibrated = false; gasCalibrated = false;
      tempBandC = TEMP_DELTA_WARN;
      clearAlertState(); currentReasons = 0;
      profiles[currentProfileIdx] = DEFAULT_PROFILES[currentProfileIdx];
      saveProfiles();
    }
    cfgVersion++;
    saveSettings();
    if (en && !isnan(tempBase) && sessionCalibrated) { resetBatch(); shelfTick(0.0f); estGoodH = remainingH; }
    char sub[24];
    if (en && !isnan(tempBase)) snprintf(sub, sizeof(sub), "%ud @ %.1fC", (unsigned)targetStorageDays, tempBase);
    else strlcpy(sub, "Normal crop limits", sizeof(sub));
    showToast(en ? "IDEAL MODE ON" : "IDEAL MODE OFF", sub);
    eventTag = "storage_mode";
    return true;
  }
  if (!strcmp(cmd, "clear_temp_base")) {
    tempBase = NAN; humBase = NAN;
    sessionCalibrated = false;   // no baseline = no absolute alerts until recalibrated
    gasCalibrated = false;
    tempBandC = TEMP_DELTA_WARN;
    clearAlertState(); currentReasons = 0;
    storageModeActive = false;
    targetStorageDays = 0;
    cfgVersion++;
    saveSettings();
    showToast("BASE CLEARED", "Calibrate again");
    return true;
  }
  if (!strcmp(cmd, "test_alarm")) { testUntil = millis() + 3000; testActive = true; return true; }
  if (!strcmp(cmd, "set_settings")) {
    if (o["device_name"].is<const char*>()) strlcpy(cfg.deviceName, o["device_name"].as<const char*>(), sizeof(cfg.deviceName));
    if (o["buzzer"].is<bool>()) cfg.buzzerEnabled = o["buzzer"];
    if (o["lock"].is<bool>())   cfg.lockManual = o["lock"];
    if (o["drift_track"].is<bool>()) cfg.driftTrackEn = o["drift_track"];
    if (o["screen_timeout_s"].is<int>()) cfg.screenTimeoutS = constrain((int)o["screen_timeout_s"], 0, 3600);
    if (o["auto_unmute_min"].is<int>())  cfg.autoUnmuteMin  = constrain((int)o["auto_unmute_min"], 0, 120);
    if (o["post_interval_s"].is<int>())  cfg.postIntervalS  = constrain((int)o["post_interval_s"], 1, 3600);
    if (o["device_key"].is<const char*>()) strlcpy(cfg.deviceKey, o["device_key"].as<const char*>(), sizeof(cfg.deviceKey));
    uint8_t w = cfg.shelfWarnPct, c = cfg.shelfCritPct;
    if (o["shelf_warn_pct"].is<int>()) w = constrain((int)o["shelf_warn_pct"], 10, 95);
    if (o["shelf_crit_pct"].is<int>()) c = constrain((int)o["shelf_crit_pct"], 11, 99);
    if (c <= w) { err = "crit must be > warn"; return false; }
    cfg.shelfWarnPct = w; cfg.shelfCritPct = c;
    cfgVersion++;
    saveSettings();
    showToast("SETTINGS SAVED", "From app");
    return true;
  }
  if (!strcmp(cmd, "set_wifi")) {
    if (!o["ssid"].is<const char*>()) { err = "ssid required"; return false; }
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    strlcpy(cfg.wifiSsid, o["ssid"].as<const char*>(), sizeof(cfg.wifiSsid));
    strlcpy(cfg.wifiPass, o["pass"] | "", sizeof(cfg.wifiPass));
    xSemaphoreGive(jsonMutex);
    saveSettings();
    reconnectCloudWs = true;
    WiFi.disconnect(false);
    WiFi.begin(cfg.wifiSsid, cfg.wifiPass);
    showToast("WIFI SAVED", cfg.wifiSsid);
    return true;
  }
  if (!strcmp(cmd, "set_backend")) {
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    if (o["url"].is<const char*>()) strlcpy(cfg.backendUrl, o["url"].as<const char*>(), sizeof(cfg.backendUrl));
    if (o["interval"].is<int>()) cfg.postIntervalS = constrain((int)o["interval"], 1, 3600);
    xSemaphoreGive(jsonMutex);
    saveSettings();
    reconnectCloudWs = true;
    showToast("BACKEND SAVED", cfg.backendUrl[0] ? "Cloud sync ON" : "Cloud sync OFF");
    return true;
  }
  if (!strcmp(cmd, "reboot")) {
    saveBatch();
    showToast("REBOOTING...", "");
    renderUI();
    delay(400);
    ESP.restart();
    return true;
  }
  err = "unknown cmd";
  return false;
}

void queueCloudSend(const String& msg) {
  if (!wsCloudConnected || msg.length() == 0) return;
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  if (cloudTxCount >= CLOUD_TX_CAP) {
    cloudTxHead = (cloudTxHead + 1) % CLOUD_TX_CAP;
    cloudTxCount--;
  }
  cloudTxRing[cloudTxTail] = msg;
  cloudTxTail = (cloudTxTail + 1) % CLOUD_TX_CAP;
  cloudTxCount++;
  xSemaphoreGive(jsonMutex);
}

void sendCloudAck(const char* cmdId, bool ok, const char* errStr) {
  if (!cmdId || !cmdId[0]) return;
  if (!wsCloudConnected) {
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    httpAckCmdId = cmdId;
    httpAckOk = ok;
    httpAckErr = (errStr && errStr[0]) ? errStr : "";
    httpAckPending = true;
    xSemaphoreGive(jsonMutex);
    return;
  }
  JsonDocument d;
  d["type"] = "ack";
  d["cmd_id"] = cmdId;
  d["ok"] = ok;
  if (errStr && errStr[0]) d["error"] = errStr;
  else d["error"] = nullptr;
  d["cfg_version"] = cfgVersion;
  String s;
  serializeJson(d, s);
  queueCloudSend(s);
}

String processBody(const String& body, CmdSrc src, bool trusted, const char* hdrKey, bool* authFail = nullptr) {
  JsonDocument in, out;
  out["type"] = "ack";
  String s;
  if (deserializeJson(in, body)) {
    out["ok"] = false; out["error"] = "bad_json";
    serializeJson(out, s); return s;
  }
  const char* key = (hdrKey && hdrKey[0]) ? hdrKey : (in["key"] | "");
  if (!trusted && !keyOk(key)) {
    if (authFail) *authFail = true;
    out["ok"] = false; out["error"] = "unauthorized";
    serializeJson(out, s); return s;
  }
  JsonArray res = out["results"].to<JsonArray>();
  int count = 0;
  bool allOk = true;
  auto runOne = [&](JsonObject o) {
    if (count++ >= 8) return;
    String err;
    JsonObject r = res.add<JsonObject>();
    r["cmd"] = o["cmd"] | "?";
    const char* cid = o["cmd_id"] | "";
    if (cid[0]) r["cmd_id"] = cid;
    bool ok = execCommand(o, src, err);
    if (!ok) allOk = false;
    r["ok"] = ok;
    if (!ok) r["error"] = err;
    if (cid[0]) sendCloudAck(cid, ok, err.c_str());
  };
  JsonVariant root = in.as<JsonVariant>();
  if (root.is<JsonArray>()) {
    for (JsonObject o : root.as<JsonArray>()) runOne(o);
  } else if (root["commands"].is<JsonArray>()) {
    JsonArray cmds = root["commands"].as<JsonArray>();
    if (cmds.size() == 0) return "{\"ok\":true,\"commands\":0}";
    for (JsonObject o : cmds) runOne(o);
  } else if (root.is<JsonObject>()) {
    runOne(root.as<JsonObject>());
  }
  out["ok"] = allOk;
  out["cfg_version"] = cfgVersion;
  serializeJson(out, s);
  publishNow();
  return s;
}

// ======================================================================
//  STATUS JSON
// ======================================================================
void addReasons(JsonArray a, uint16_t r) {
  if (r & R_GAS_CRIT)       a.add("GAS_CRIT");
  if (r & R_GAS_WARN)       a.add("GAS_WARN");
  if (r & R_GAS_JUMP_CRIT)  a.add("GAS_SPIKE_CRIT");
  if (r & R_GAS_JUMP)       a.add("GAS_SPIKE");
  if (r & R_RATE)           a.add("GAS_RISING_FAST");
  if (r & R_TEMP_HI)        a.add("TEMP_HIGH");
  if (r & R_TEMP_LO)        a.add("TEMP_LOW");
  if (r & R_HUM_HI)         a.add("HUMIDITY_HIGH");
  if (r & R_HUM_RISE_CRIT)  a.add("HUMIDITY_SPIKE_CRIT");
  if (r & R_HUM_RISE)       a.add("HUMIDITY_SPIKE");
  if (r & R_SHELF_CRIT)     a.add("SHELF_CRIT");
  if (r & R_SHELF_WARN)     a.add("SHELF_WARN");
  if (r & R_SENSOR)         a.add("DHT_ERROR");
}

void refreshStatusJson() {
  const Profile& p = profiles[currentProfileIdx];
  char msg[16], msg2[20], dur[14];
  getActiveMessages(msg, sizeof(msg), msg2, sizeof(msg2));
  fmtDuration(remainingH, dur, sizeof(dur));
  bool notifyNow = notifyPending;

  JsonDocument d;
  d["type"] = "status";
  d["event"] = eventTag;
  d["id"] = deviceId;
  d["name"] = cfg.deviceName;
  d["fw"] = FW_VERSION;
  d["seq"] = ++seqCounter;
  d["cfg_version"] = cfgVersion;
  d["uptime_s"] = millis() / 1000;
  d["buffered"] = false;
  d["boot_reason"] = bootReasonStr;
  time_t nowT = time(nullptr);
  if (nowT > 1700000000) d["ts"] = (uint32_t)nowT;

  JsonObject pr = d["profile"].to<JsonObject>();
  pr["idx"] = currentProfileIdx; pr["code"] = p.code; pr["name"] = p.name;
  pr["ratio_warn"] = rnd(p.ratioWarn, 3); pr["ratio_crit"] = rnd(p.ratioCrit, 3);
  pr["temp_max"] = rnd(p.tempMax, 1);     pr["temp_min"] = rnd(p.tempMin, 1);
  pr["hum_max"] = rnd(p.humMax, 1);
  pr["shelf_ref_h"] = rnd(p.shelfRefH, 1); pr["q10"] = rnd(p.q10, 2);

  JsonObject s = d["sensors"].to<JsonObject>();
  if (validDht()) {
    s["temp_c"] = rnd(lastTemp, 1); s["hum_pct"] = rnd(lastHum, 1); s["dew_c"] = rnd(lastDewPt, 1);
  } else {
    s["temp_c"] = nullptr; s["hum_pct"] = nullptr; s["dew_c"] = nullptr;
  }
  if (isnan(tempBase)) s["temp_base"] = nullptr;
  else s["temp_base"] = rnd(tempBase, 1);
  if (isnan(humBase)) s["hum_base"] = nullptr;
  else s["hum_base"] = rnd(humBase, 1);
  s["temp_band"] = rnd(tempBandC, 1);
  s["storage_mode"] = storageModeActive;
  s["target_days"] = targetStorageDays;
  s["gas_monitoring"] = gasCalibrated;
  s["vout"] = rnd(lastVout, 3);
  s["rs_kohm"] = rnd(lastRs, 2);
  s["rs_base"] = rnd(rsCleanAir, 2);
  s["ratio"] = rnd(lastRatio, 3);
  s["drop_per_min"] = rnd(ratioDropPerMin, 4);
  s["gas_jump"] = rnd(gasJumpFrac, 3);
  s["hum_rise"] = rnd(humRise, 1);
  s["nh3_ppm"] = rnd(lastNh3, 1);
  s["warmup_s"] = warmupRemainingS();
  s["gas_confidence"] = rnd(gasConfidence, 2);
  float vbat = readBatteryVolts();
  if (!isnan(vbat)) {
    s["vbat_v"] = rnd(vbat, 2);
    s["battery_pct"] = constrain((int)roundf((vbat - 3.2f) / 1.0f * 100.0f), 0, 100);
  } else {
    s["vbat_v"] = nullptr;
    s["battery_pct"] = nullptr;
  }

  JsonObject sh = d["shelf"].to<JsonObject>();
  if (sessionCalibrated) {
    sh["consumed_pct"] = rnd(consumedFrac * 100.0f, 1);
    sh["remaining_h"] = rnd(remainingH, 2);
    sh["remaining_txt"] = dur;
    sh["speed_x"] = rnd(lastRatePerH * p.shelfRefH, 2);
  } else {            // not calibrated: no stale numbers (null)
    sh["consumed_pct"] = nullptr;
    sh["remaining_h"] = nullptr;
    sh["remaining_txt"] = "--";
    sh["speed_x"] = nullptr;
  }
  sh["batch_s"] = sessionCalibrated ? (uint32_t)batchSec : 0;
  sh["session_id"] = sessionId;
  sh["session_start_ts"] = sessionStartTs;
  char egDur[14];
  fmtDuration(estGoodH, egDur, sizeof(egDur));
  if (sessionCalibrated) {
    sh["est_good_h"] = rnd(estGoodH, 2);
    sh["est_good_txt"] = egDur;
  } else {
    sh["est_good_h"] = nullptr;
    sh["est_good_txt"] = nullptr;
  }

  JsonObject mon = d["monitoring"].to<JsonObject>();
  const char* monState = calActive ? "calibrating"
                       : (sessionCalibrated ? "active"
                       : (!gasWarmedUp() ? "warmup" : "await_cal"));
  mon["state"] = monState;
  mon["gas_warmup_left_s"] = warmupRemainingS();

  JsonObject a = d["alert"].to<JsonObject>();
  a["level"] = (int)currentAlert;
  a["text"] = msg;
  a["sub"] = msg2;
  a["muted"] = alarmMuted;
  a["episode"] = alertEpisodeId;      // same id for the whole incident
  a["notify"] = notifyNow;            // true in exactly ONE message per incident / escalation
  addReasons(a["reasons"].to<JsonArray>(), currentAlert == ALERT_NONE ? 0 : (currentReasons ? currentReasons : activeAlertReasons));

  JsonObject c = d["control"].to<JsonObject>();
  c["last_src"] = SRC_NAMES[lastCtrlSrc];
  c["locked"] = cfg.lockManual;
  c["screen_on"] = !screenSleep;
  c["page"] = uiPage;
  c["calibrating"] = calActive;
  c["buzzer_en"] = cfg.buzzerEnabled;

  JsonObject n = d["net"].to<JsonObject>();
  bool conn = (WiFi.status() == WL_CONNECTED);
  n["wifi"] = conn;
  n["rssi"] = conn ? WiFi.RSSI() : 0;
  n["ip"] = conn ? WiFi.localIP().toString() : String("");
  n["ap_ip"] = WiFi.softAPIP().toString();
  n["backend"] = wsCloudConnected ? 1 : (int)backendState;
  n["app_clients"] = wsServer.connectedClients();

  String tmp;
  serializeJson(d, tmp);
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  statusJson = tmp;
  statusHasNotify = notifyNow;
  xSemaphoreGive(jsonMutex);
}

String buildProfilesJson() {
  JsonDocument d;
  d["type"] = "profiles";
  d["current"] = currentProfileIdx;
  JsonArray arr = d["profiles"].to<JsonArray>();
  for (uint8_t i = 0; i < MAX_PROFILES; i++) {
    JsonObject o = arr.add<JsonObject>();
    o["idx"] = i; o["code"] = profiles[i].code; o["name"] = profiles[i].name;
    o["ratio_warn"] = rnd(profiles[i].ratioWarn, 3); o["ratio_crit"] = rnd(profiles[i].ratioCrit, 3);
    o["temp_max"] = rnd(profiles[i].tempMax, 1); o["temp_min"] = rnd(profiles[i].tempMin, 1);
    o["hum_max"] = rnd(profiles[i].humMax, 1);
    o["shelf_ref_h"] = rnd(profiles[i].shelfRefH, 1); o["q10"] = rnd(profiles[i].q10, 2);
  }
  String s; serializeJson(d, s); return s;
}

String buildConfigJson() {
  JsonDocument d;
  d["type"] = "config";
  d["id"] = deviceId; d["name"] = cfg.deviceName; d["fw"] = FW_VERSION;
  d["cfg_version"] = cfgVersion;
  d["wifi_ssid"] = cfg.wifiSsid;
  d["backend_url"] = cfg.backendUrl;
  d["post_interval_s"] = cfg.postIntervalS;
  d["buzzer"] = cfg.buzzerEnabled; d["lock"] = cfg.lockManual;
  d["screen_timeout_s"] = cfg.screenTimeoutS;
  d["shelf_warn_pct"] = cfg.shelfWarnPct; d["shelf_crit_pct"] = cfg.shelfCritPct;
  d["auto_unmute_min"] = cfg.autoUnmuteMin;
  d["drift_track"] = cfg.driftTrackEn;
  d["ap_name"] = apName;
  String s; serializeJson(d, s); return s;
}

// Local (phone-on-AP) broadcast: notify:true is delivered once per incident level only
void broadcastLocal(const String& snap) {
  if (wsServer.connectedClients() == 0) return;
  String out = snap;
  if (out.indexOf("\"notify\":true") >= 0) {
    uint32_t key = alertEpisodeId * 4u + (uint32_t)episodeMaxLevel;
    if (key == localNotifiedKey) out.replace("\"notify\":true", "\"notify\":false");
    else localNotifiedKey = key;
  }
  wsServer.broadcastTXT(out.c_str(), out.length());
}

// Push current status to the cloud WebSocket; clears the one-shot notify flag once queued
void cloudSendStatus() {
  if (!wsCloudConnected) return;
  String snap;
  bool nf;
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  snap = statusJson;
  nf = statusHasNotify;
  xSemaphoreGive(jsonMutex);
  queueCloudSend(snap);
  if (nf) notifyPending = false;
}

void publishNow() {
  refreshStatusJson();
  String snap;
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  snap = statusJson;
  xSemaphoreGive(jsonMutex);
  broadcastLocal(snap);
  cloudSendStatus();
}

// ======================================================================
//  NETWORK: Local REST + WS(:81), Outbound Cloud WS + HTTP Fallback
// ======================================================================
void sendCors() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type, X-Device-Key");
  server.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
}
void sendJson(int code, const String& body) { sendCors(); server.send(code, "application/json", body); }

void handleCmdHttp() {
  String hk = server.header("X-Device-Key");
  if (hk.length() == 0) hk = server.arg("key");
  bool authFail = false;
  String res = processBody(server.arg("plain"), SRC_APP, false, hk.c_str(), &authFail);
  sendJson(authFail ? 401 : 200, res);
}

void handleNotFound() {
  if (server.method() == HTTP_OPTIONS) { sendCors(); server.send(204); return; }
  sendJson(404, "{\"error\":\"not_found\"}");
}

void wsServerEvent(uint8_t num, WStype_t type, uint8_t* payload, size_t length) {
  if (type == WStype_CONNECTED) {
    String snap;
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    snap = statusJson;
    xSemaphoreGive(jsonMutex);
    snap.replace("\"notify\":true", "\"notify\":false");   // a fresh connection must not re-notify
    wsServer.sendTXT(num, snap.c_str(), snap.length());
    String pj = buildProfilesJson();
    wsServer.sendTXT(num, pj.c_str(), pj.length());
  } else if (type == WStype_TEXT) {
    if (length == 0 || length > 1500) return;
    String msg((const char*)payload, length);
    String ack = processBody(msg, SRC_APP, false, nullptr);
    wsServer.sendTXT(num, ack.c_str(), ack.length());
  }
}

void queuePendingCmd(const String& msg) {
  xSemaphoreTake(jsonMutex, portMAX_DELAY);
  if (cmdRxCount >= CMD_RX_CAP) {
    cmdRxHead = (cmdRxHead + 1) % CMD_RX_CAP;
    cmdRxCount--;
  }
  pendingCmdRing[cmdRxTail] = msg;
  cmdRxTail = (cmdRxTail + 1) % CMD_RX_CAP;
  cmdRxCount++;
  xSemaphoreGive(jsonMutex);
}

void handleCloudMessage(const String& msg) {
  JsonDocument d;
  if (deserializeJson(d, msg)) return;
  const char* t = d["type"] | "";
  if (!strcmp(t, "decision")) {
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    cloudDec.valid = true;
    cloudDec.level = d["level"] | 0;
    cloudDec.riskPct = (uint8_t)constrain((int)roundf((d["risk"] | 0.0f) * 100.0f), 0, 100);
    cloudDec.cfgVersion = d["cfg_version"] | cfgVersion;
    cloudDec.receivedMs = millis();
    strlcpy(cloudDec.msg, d["msg"] | "ALERT", sizeof(cloudDec.msg));
    strlcpy(cloudDec.msg2, d["msg2"] | "", sizeof(cloudDec.msg2));
    xSemaphoreGive(jsonMutex);
  } else if (!strcmp(t, "command") || d["cmd"].is<const char*>()) {
    queuePendingCmd(msg);
  }
}

volatile unsigned long wsDiscMs = 0;

void wsClientEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      wsCloudConnected = true;
      wsDiscMs = 0;
      backendState = 1;
      pushNow = true;           // full status immediately after (re)connect
      break;
    case WStype_DISCONNECTED:
      wsCloudConnected = false;
      if (wsDiscMs == 0) wsDiscMs = millis();
      if (WiFi.status() != WL_CONNECTED || (millis() - wsDiscMs) > 12000UL) {
        backendState = 2;
      }
      break;
    case WStype_TEXT:
      if (length > 0 && length <= 4096) {
        String msg((const char*)payload, length);
        handleCloudMessage(msg);
      }
      break;
    default:
      break;
  }
}

bool parseBackendHostPort(const char* url, bool& isSsl, String& host, uint16_t& port, String& basePath) {
  String u(url);
  u.trim();
  if (u.length() < 8) return false;
  isSsl = u.startsWith("https://") || u.startsWith("wss://");
  int schemeEnd = u.indexOf("://");
  if (schemeEnd < 0) return false;
  String rest = u.substring(schemeEnd + 3);
  int slashIdx = rest.indexOf('/');
  String hostPort = (slashIdx >= 0) ? rest.substring(0, slashIdx) : rest;
  basePath = (slashIdx >= 0) ? rest.substring(slashIdx) : "";
  int colonIdx = hostPort.indexOf(':');
  if (colonIdx >= 0) {
    host = hostPort.substring(0, colonIdx);
    port = (uint16_t)hostPort.substring(colonIdx + 1).toInt();
  } else {
    host = hostPort;
    port = isSsl ? 443 : 80;
  }
  return host.length() > 0;
}

void startCloudWs() {
  if (!cfg.backendUrl[0] || WiFi.status() != WL_CONNECTED) return;
  bool isSsl = false;
  String host, basePath;
  uint16_t port = 80;
  if (!parseBackendHostPort(cfg.backendUrl, isSsl, host, port, basePath)) return;
  String wsPath = "/ws/device?id=" + String(deviceId) + "&key=" + String(cfg.deviceKey);
  static char hdrBuf[64];
  snprintf(hdrBuf, sizeof(hdrBuf), "X-Device-Key: %s", cfg.deviceKey);
  wsClient.setExtraHeaders(hdrBuf);
  if (isSsl) wsClient.beginSSL(host.c_str(), port, wsPath.c_str());
  else wsClient.begin(host.c_str(), port, wsPath.c_str());
  wsClient.onEvent(wsClientEvent);
  wsClient.setReconnectInterval(3000);
  wsClient.enableHeartbeat(25000, 12000, 3);
  cloudWsStarted = true;
}

void netTask(void*) {
  WiFiClient plain;
  WiFiClientSecure secure;
  secure.setInsecure();
  unsigned long lastPost = 0;

  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(10));
    if (reconnectCloudWs) {
      reconnectCloudWs = false;
      wsClient.disconnect();
      wsCloudConnected = false;
      cloudWsStarted = false;
    }
    if (WiFi.status() != WL_CONNECTED) {
      wsCloudConnected = false;
      backendState = 2;
      continue;
    }

    char url[sizeof(cfg.backendUrl)], key[sizeof(cfg.deviceKey)];
    uint16_t intervalS;
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    strlcpy(url, cfg.backendUrl, sizeof(url));
    strlcpy(key, cfg.deviceKey, sizeof(key));
    intervalS = cfg.postIntervalS;
    xSemaphoreGive(jsonMutex);

    if (!url[0]) { backendState = 0; continue; }

    // Run Cloud WebSocket on Core 0 so TLS never blocks buttons on Core 1
    if (!cloudWsStarted) startCloudWs();
    wsClient.loop();

    while (wsCloudConnected) {
      String out;
      bool hasMore = false;
      xSemaphoreTake(jsonMutex, portMAX_DELAY);
      if (cloudTxCount > 0) {
        out = cloudTxRing[cloudTxHead];
        cloudTxRing[cloudTxHead] = "";
        cloudTxHead = (cloudTxHead + 1) % CLOUD_TX_CAP;
        cloudTxCount--;
        hasMore = true;
      }
      xSemaphoreGive(jsonMutex);
      if (!hasMore) break;
      if (out.length() > 0) wsClient.sendTXT(out);
    }

    if (wsCloudConnected) continue;

    unsigned long now = millis();
    unsigned long gap = (backendState == 2) ? 15000UL : (unsigned long)intervalS * 1000UL;
    bool due = (pushNow && backendState != 2) || (now - lastPost >= gap);
    if (!due) continue;
    pushNow = false; lastPost = now;

    String ingestUrl(url);
    if (!ingestUrl.endsWith("/ingest") && !ingestUrl.endsWith("/telemetry")) {
      if (ingestUrl.endsWith("/")) ingestUrl += "api/v1/ingest";
      else ingestUrl += "/api/v1/ingest";
    }

    String body;
    bool bodyNotify;
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    body = statusJson;
    bodyNotify = statusHasNotify;
    xSemaphoreGive(jsonMutex);

    HTTPClient http;
    bool https = ingestUrl.startsWith("https");
    bool began = https ? http.begin(secure, ingestUrl) : http.begin(plain, ingestUrl);
    if (!began) { backendState = 2; lastHttpCode = -1; continue; }
    http.setConnectTimeout(3000);
    http.setTimeout(5000);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Device-Key", key);
    http.addHeader("X-Device-Id", deviceId);
    int code = http.POST(body);
    lastHttpCode = code;
    if (code >= 200 && code < 300) {
      backendState = 1;
      if (bodyNotify) notifyPending = false;     // delivered: stop re-sending notify:true
      String resp = http.getString();
      resp.trim();
      appOnlineBackend = (resp.indexOf("\"app_online\":true") >= 0);
      if (resp.length() > 1 && resp.indexOf("\"cmd\"") >= 0 && (resp[0] == '{' || resp[0] == '[')) {
        queuePendingCmd(resp);
      }
    } else {
      backendState = 2;
      appOnlineBackend = false;
      String buffered = body;
      buffered.replace("\"notify\":true", "\"notify\":false");
      bufferOfflineSample(buffered);
    }
    http.end();

    if (httpAckPending) {
      String cid, cerr;
      bool cok;
      xSemaphoreTake(jsonMutex, portMAX_DELAY);
      cid = httpAckCmdId; cok = httpAckOk; cerr = httpAckErr;
      httpAckPending = false;
      xSemaphoreGive(jsonMutex);
      if (cid.length() > 0) {
        String ackUrl(url);
        if (ackUrl.endsWith("/")) ackUrl.remove(ackUrl.length() - 1);
        ackUrl += "/api/v1/devices/" + String(deviceId) + "/commands/" + cid + "/ack";
        HTTPClient httpAck;
        bool b2 = ackUrl.startsWith("https") ? httpAck.begin(secure, ackUrl) : httpAck.begin(plain, ackUrl);
        if (b2) {
          httpAck.setConnectTimeout(3000);
          httpAck.setTimeout(3000);
          httpAck.addHeader("Content-Type", "application/json");
          httpAck.addHeader("X-Device-Key", key);
          String ab = String("{\"ok\":") + (cok ? "true" : "false") + (cerr.length() ? (",\"error\":\"" + cerr + "\"}") : "}");
          httpAck.POST(ab);
          httpAck.end();
        }
      }
    }
  }
}

void initNetwork() {
  WiFi.mode(WIFI_AP_STA);
  delay(50);
  uint8_t mac[6];
  WiFi.macAddress(mac);
  snprintf(deviceId, sizeof(deviceId), "CC-%02X%02X%02X", mac[3], mac[4], mac[5]);
  snprintf(apName, sizeof(apName), "AgriGuard-%02X%02X", mac[4], mac[5]);
  WiFi.setAutoReconnect(true);
  WiFi.softAP(apName, AP_PASSWORD);
  if (cfg.wifiSsid[0]) WiFi.begin(cfg.wifiSsid, cfg.wifiPass);

  configTime(21600, 0, "pool.ntp.org", "time.google.com"); // UTC+6 Bangladesh Standard Time
  if (MDNS.begin(deviceId)) MDNS.addService("http", "tcp", 80);

  const char* hdrs[] = { "X-Device-Key" };
  server.collectHeaders(hdrs, 1);
  server.on("/", HTTP_GET, []() {
    sendJson(200, String("{\"device\":\"") + deviceId + "\",\"fw\":\"" FW_VERSION "\",\"api\":[\"/api/status\",\"/api/profiles\",\"/api/config\",\"POST /api/cmd\"]}");
  });
  server.on("/api/status", HTTP_GET, []() {
    String snap;
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    snap = statusJson;
    xSemaphoreGive(jsonMutex);
    snap.replace("\"notify\":true", "\"notify\":false");
    sendJson(200, snap);
  });
  server.on("/api/profiles", HTTP_GET, []() { sendJson(200, buildProfilesJson()); });
  server.on("/api/config",   HTTP_GET, []() { sendJson(200, buildConfigJson()); });
  server.on("/api/cmd",      HTTP_POST, handleCmdHttp);
  server.onNotFound(handleNotFound);
  server.begin();

  wsServer.begin();
  wsServer.onEvent(wsServerEvent);

  xTaskCreatePinnedToCore(netTask, "net", 20480, nullptr, 1, nullptr, 0);
}

void pollSerialCommands() {
  static String line;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (line.length() > 1 && (line[0] == '{' || line[0] == '[')) {
        Serial.println(processBody(line, SRC_SERIAL, true, nullptr));
      }
      line = "";
    } else if (line.length() < 1024) {
      line += c;
    }
  }
}

// Non-blocking serial telemetry: only writes what fits into the UART TX buffer,
// the rest is sent on the next loop() pass. Never stalls the main loop.
void queueSerialTelemetry() {
  if (!SERIAL_TELEMETRY) return;
  if (serialPos < serialOut.length()) return;   // previous line still draining -> skip
  serialOut = statusJson;
  serialOut.replace("\"notify\":true", "\"notify\":false");
  serialOut += '\n';
  serialPos = 0;
}

void serialPump() {
  if (serialPos >= serialOut.length()) return;
  int room = Serial.availableForWrite();
  if (room <= 0) return;
  size_t rem = serialOut.length() - serialPos;
  size_t n = ((size_t)room < rem) ? (size_t)room : rem;
  Serial.write((const uint8_t*)serialOut.c_str() + serialPos, n);
  serialPos += n;
  if (serialPos >= serialOut.length()) { serialOut = ""; serialPos = 0; }
}

// ======================================================================
//  BUTTONS  (dedicated task -> event queue -> loop dispatch)
// ======================================================================
bool wakeConsumed() {
  markActivity();
  if (screenSleep) { screenSleep = false; u8g2.setPowerSave(0); return true; }
  // First press during the logo splash only skips the splash (no accidental action)
  if (logoSplashUntil > 0 && !deadlineReached(logoSplashUntil)) { logoSplashUntil = 0; return true; }
  logoSplashUntil = 0;
  return false;
}

void confirmCrop() {
  if (menuSel != currentProfileIdx) {
    setProfile(menuSel, SRC_MANUAL);
  } else {
    bootStage = STAGE_RUNNING;
    showToast("NO CHANGE", profiles[currentProfileIdx].name);
  }
}

// BTN1 (GPIO 25): Short = Page / Dismiss Alert / Menu Next | Long = Open Crop Menu
void onNavShort() {
  startBeep(25);
  if (wakeConsumed()) { renderUI(); return; }
  if (calWaitWarmup && !sessionCalibrated) {
    calWaitWarmup = false;
    showToast("CALIB CANCELLED", "Wait for warm-up");
    renderUI();
    return;
  }
  if (bootStage == STAGE_CROP_MENU) {
    menuSel = (menuSel + 1) % MAX_PROFILES;
    bootStageMs = millis();
    renderUI();
    return;
  }
  if (bootStage == STAGE_CALIB_PROMPT) {
    bootStage = STAGE_RUNNING;
    renderUI();
    return;
  }
  if (currentAlert != ALERT_NONE) {
    acknowledgeAndClearAlert(SRC_MANUAL);
    renderUI();
    return;
  }
  uiPage = (uiPage + 1) % TOTAL_PAGES;
  lastCtrlSrc = SRC_MANUAL;
  renderUI();
}

void onNavLong() {
  startBeep(120);
  if (wakeConsumed()) { renderUI(); return; }
  if (bootStage == STAGE_CROP_MENU) {
    confirmCrop();
    renderUI();
    return;
  }
  if (cfg.lockManual) { showToast("LOCKED BY APP", "Change crop in app"); renderUI(); return; }
  if (calActive) return;
  menuSel = currentProfileIdx;
  bootStage = STAGE_CROP_MENU;
  bootStageMs = millis();
  renderUI();
}

// BTN2 (GPIO 26): Short = Confirm Crop / Mute | Long = Calibrate (Temp + Gas)
void onActShort() {
  startBeep(25);
  if (wakeConsumed()) { renderUI(); return; }
  if (bootStage == STAGE_CROP_MENU) {
    confirmCrop();
    renderUI();
    return;
  }
  if (bootStage == STAGE_CALIB_PROMPT) {
    showToast("HOLD BTN2", "Hold 0.65s to Calib", 1800);
    renderUI();
    return;
  }
  lastCtrlSrc = SRC_MANUAL;
  if (currentAlert == ALERT_NONE) {
    showToast("NO ACTIVE ALARM", "Nothing to mute");
  } else {
    alarmMuted = !alarmMuted;
    if (alarmMuted) muteSinceMs = millis();
    autoMuteDone = true;   // user decided: don't let the auto-mute override it
  }
  publishNow();
  renderUI();
}

void onActLong() {
  startBeep(120);
  if (wakeConsumed()) { renderUI(); return; }
  if (cfg.lockManual) { showToast("LOCKED BY APP", "Calibrate from app"); renderUI(); return; }
  startCalibration(SRC_MANUAL);
  renderUI();
}

void onSysShort() {
  startBeep(25);
  markActivity();
  if (bootStage == STAGE_CROP_MENU) {
    bootStage = STAGE_RUNNING;
    renderUI();
    return;
  }
  screenSleep = !screenSleep;
  u8g2.setPowerSave(screenSleep ? 1 : 0);
  if (!screenSleep) {
    showLogoSplash(1200);
    renderUI();
  }
}

void onSysLong() {
  startBeep(120);
  if (wakeConsumed()) { renderUI(); return; }
  lastCtrlSrc = SRC_MANUAL;
  resetSessionPeaks();
  showToast("SESSION RESET", "Peaks cleared");
  publishNow();
  renderUI();
}

// High-priority sampler: 2 ms period, 10 ms debounce, never blocked by loop().
// Short press = event on release; long press = event as soon as hold >= LONG_PRESS_MS.
void buttonTask(void*) {
  struct BtnState { uint8_t pin; bool pressed; uint8_t cnt; bool longSent; uint32_t pressMs; };
  BtnState b[3] = {
    { (uint8_t)BTN_NAV_PIN, false, 0, false, 0 },
    { (uint8_t)BTN_ACT_PIN, false, 0, false, 0 },
    { (uint8_t)BTN_SYS_PIN, false, 0, false, 0 }
  };
  for (;;) {
    uint32_t now = millis();
    for (uint8_t i = 0; i < 3; i++) {
      bool raw = (digitalRead(b[i].pin) == LOW);
      if (raw != b[i].pressed) {
        uint8_t needed = raw ? BTN_STABLE_SAMPLES : BTN_RELEASE_SAMPLES;
        if (++b[i].cnt >= needed) {
          b[i].cnt = 0;
          b[i].pressed = raw;
          if (raw) {
            b[i].pressMs = now;
            b[i].longSent = false;
          } else if (!b[i].longSent) {
            BtnMsg m = { i, BTN_SHORT };
            xQueueSend(btnQueue, &m, 0);
          }
        }
      } else {
        b[i].cnt = 0;
        if (b[i].pressed && !b[i].longSent && (now - b[i].pressMs) >= LONG_PRESS_MS) {
          b[i].longSent = true;
          BtnMsg m = { i, BTN_LONG };
          xQueueSend(btnQueue, &m, 0);
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(BTN_SAMPLE_MS));
  }
}

void handleButtonEvents() {
  if (!btnQueue) return;
  BtnMsg m;
  while (xQueueReceive(btnQueue, &m, 0) == pdTRUE) {
    switch (m.id) {
      case BTN_ID_NAV: if (m.type == BTN_SHORT) onNavShort(); else onNavLong(); break;
      case BTN_ID_ACT: if (m.type == BTN_SHORT) onActShort(); else onActLong(); break;
      case BTN_ID_SYS: if (m.type == BTN_SHORT) onSysShort(); else onSysLong(); break;
    }
  }
}

// ======================================================================
//  SETUP / LOOP (fast start: live T/H on OLED <= 3s)
// ======================================================================
void setup() {
  Serial.begin(115200);
  bootMs = millis();
  bootReasonStr = getBootReasonStr();
  jsonMutex = xSemaphoreCreateMutex();
  fsMutex = xSemaphoreCreateMutex();
  littleFsReady = LittleFS.begin(true);

  pinMode(BTN_NAV_PIN, INPUT_PULLUP);
  pinMode(BTN_ACT_PIN, INPUT_PULLUP);
  pinMode(BTN_SYS_PIN, INPUT_PULLUP);
  pinMode(LED_RED_PIN, OUTPUT);
  pinMode(LED_YEL_PIN, OUTPUT);
  pinMode(LED_GRN_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  ledWrite(LED_RED_PIN, false); ledWrite(LED_YEL_PIN, false);
  ledWrite(LED_GRN_PIN, false); buzWrite(false);

  // Button sampler task: start early so presses during boot are not lost
  btnQueue = xQueueCreate(16, sizeof(BtnMsg));
  xTaskCreatePinnedToCore(buttonTask, "btn", 3072, nullptr, 4, nullptr, 1);

  analogReadResolution(12);
  analogSetPinAttenuation(MQ135_PIN, ADC_11db);

  loadAll();
  menuSel = currentProfileIdx;

#if ESP_IDF_VERSION_MAJOR >= 5
  esp_task_wdt_config_t wdtCfg = { .timeout_ms = 15000, .idle_core_mask = 0, .trigger_panic = true };
  esp_task_wdt_reconfigure(&wdtCfg);
  esp_task_wdt_add(NULL);
#else
  esp_task_wdt_init(15, true);
  esp_task_wdt_add(NULL);
#endif

  Wire.begin(21, 22);
  Wire.setClock(400000);
  u8g2.begin();
  u8g2.setFontMode(1);
  climateSensor->begin();

  // Logo + LED/buzzer self test (RED -> YELLOW -> GREEN -> beep) = quick wiring check
  u8g2.clearBuffer();
  drawLogoScreen();
  u8g2.sendBuffer();
  ledSelfTest();

  // Immediate first sensor read at boot
  float t0, h0;
  if (climateSensor->read(t0, h0)) {
    lastTemp = t0; lastHum = h0; lastDhtOkMs = millis();
    lastDewPt = calcDewPoint(t0, h0);
    maxTempSession = t0; maxHumSession = h0;
    dhtTBuf[0] = t0; dhtHBuf[0] = h0; dhtIdx = 1; dhtFill = 1;
    pushHumSample(h0);
  }
  lastVout = readAdcVolts() * ADC_DIVIDER_RATIO;
  lastRs = smoothRs(correctedRs(lastVout));
  lastRatio = lastRs / rsCleanAir;
  bootFirstRatio = lastRatio;

  initNetwork();
  delay(200);

  resetSessionPeaks();
  markActivity();
  bootStage = STAGE_CROP_MENU;
  bootStageMs = millis();
  showLogoSplash(1200);
  refreshStatusJson();
  renderUI();

  // LED / buzzer driver task (10 ms) - independent of everything that can block loop()
  xTaskCreatePinnedToCore(outputTask, "out", 3072, nullptr, 3, nullptr, 1);

  // Drop any presses that happened while booting (bounce / held button at power-on)
  xQueueReset(btnQueue);
}

void loop() {
  esp_task_wdt_reset();
  unsigned long now = millis();

  // ---- manual controls first (zero latency: events were captured by buttonTask) ----
  handleButtonEvents();

  // ---- communication ----
  server.handleClient();
  handleButtonEvents();
  wsServer.loop();
  pollSerialCommands();
  serialPump();

  for (;;) {
    String cmd;
    bool hasCmd = false;
    xSemaphoreTake(jsonMutex, portMAX_DELAY);
    if (cmdRxCount > 0) {
      cmd = pendingCmdRing[cmdRxHead];
      pendingCmdRing[cmdRxHead] = "";
      cmdRxHead = (cmdRxHead + 1) % CMD_RX_CAP;
      cmdRxCount--;
      hasCmd = true;
    }
    xSemaphoreGive(jsonMutex);
    if (!hasCmd) break;
    processBody(cmd, SRC_CLOUD, true, nullptr);
  }
  if (profilesRequested) {
    profilesRequested = false;
    String pj = buildProfilesJson();
    wsServer.broadcastTXT(pj.c_str(), pj.length());
  }

  // ---- replay offline buffer if cloud WS connected ----
  if (wsCloudConnected && (now - lastOfflineReplayMs > 3000)) {
    lastOfflineReplayMs = now;
    replayOfflineSamples();
  }

  // ---- Wi-Fi retry (60s backoff; pause while phone is connected to AP so AP stays rock-solid) ----
  static unsigned long lastWifiTry = 0;
  if (cfg.wifiSsid[0] && WiFi.status() != WL_CONNECTED && WiFi.softAPgetStationNum() == 0 && now - lastWifiTry > 60000UL) {
    lastWifiTry = now;
    WiFi.begin(cfg.wifiSsid, cfg.wifiPass);
  }

  // ---- Climate sensor every 2.1 s (matches Adafruit DHT11 cache) ----
  static unsigned long lastDhtMs = 0;
  if (!calActive && now - lastDhtMs >= 2100) {
    lastDhtMs = now;
    float t, h;
    if (climateSensor->read(t, h)) {
      // median-of-3 removes single-sample DHT glitches (false alerts) without adding much delay
      dhtTBuf[dhtIdx] = t; dhtHBuf[dhtIdx] = h;
      dhtIdx = (dhtIdx + 1) % 3;
      if (dhtFill < 3) dhtFill++;
      float ft = (dhtFill >= 3) ? med3(dhtTBuf[0], dhtTBuf[1], dhtTBuf[2]) : t;
      float fh = (dhtFill >= 3) ? med3(dhtHBuf[0], dhtHBuf[1], dhtHBuf[2]) : h;
      lastHum = fh; lastTemp = ft; lastDhtOkMs = now;
      lastDewPt = calcDewPoint(ft, fh);
      if (ft > maxTempSession) maxTempSession = ft;
      if (fh > maxHumSession) maxHumSession = fh;
      pushHumSample(fh);
      updateHumRise();
    }
    handleButtonEvents();   // DHT read blocks ~25ms: serve any queued press right after
  }

  calibrationTick();
  if (calWaitWarmup && gasWarmedUp() && !calActive) {
    startCalibration(calWaitSrc, false, sessionCalibrated);
  }

  // ---- 2 Hz (500 ms) fast measurement / model / alert tick ----
  static unsigned long lastTickMs = millis();
  static uint32_t halfSecCounter = 0;
  if (!calActive && now - lastTickMs >= 500) {
    float dtS = (now - lastTickMs) / 1000.0f;
    if (dtS > 5.0f) dtS = 5.0f;
    lastTickMs = now;
    halfSecCounter++;

    updateGasConfidence();
    lastVout  = readAdcVolts() * ADC_DIVIDER_RATIO;
    lastRs    = smoothRs(correctedRs(lastVout));
    lastRatio = lastRs / rsCleanAir;
    float r0  = rsCleanAir / CLEAN_AIR_FACTOR;
    lastNh3   = constrain(NH3_A * powf(lastRs / r0, NH3_B), 0.0f, 999.0f);
    updateGasSlow();
    if (!validDht()) humRise = 0.0f;

    if (!isProvisional() && lastRatio < minRatioSession) minRatioSession = lastRatio;

    if (halfSecCounter % 4 == 0) {
      if (rateCount < 7) rateCount++;
      for (int i = 6; i > 0; i--) rateHist[i] = rateHist[i - 1];
      rateHist[0] = lastRatio;
      if (rateCount >= 5) ratioDropPerMin = (rateHist[4] - lastRatio) * 7.5f;
    }
    if (halfSecCounter % 10 == 0) {
      if (trendCount >= TREND_N) { memmove(trend, trend + 1, TREND_N - 1); trendCount = TREND_N - 1; }
      trend[trendCount++] = (uint8_t)(ratioNorm(lastRatio) * 100.0f);
    }

    // Apply power-off elapsed time once NTP syncs
    if (!offlineElapsedApplied) {
      time_t nowT = time(nullptr);
      if (nowT > 1700000000) {
        offlineElapsedApplied = true;
        if (lastBatchEpoch > 1700000000 && (uint32_t)nowT > lastBatchEpoch) {
          uint32_t gapS = (uint32_t)nowT - lastBatchEpoch;
          if (gapS < 86400UL * 30) shelfTick((float)gapS);
        }
        saveBatch();
      }
    }

    trackBaselineDrift();
    shelfTick(dtS);
    updateAlertState();

    if (cfg.screenTimeoutS > 0 && !screenSleep && currentAlert == ALERT_NONE &&
        (now - lastActivityMs) > (unsigned long)cfg.screenTimeoutS * 1000UL) {
      screenSleep = true; u8g2.setPowerSave(1);
    }

    if (halfSecCounter % 120 == 0) saveBatch(); // persist real-time session every 60s

    refreshStatusJson();
    eventTag = "tick";

    if (wsServer.connectedClients() > 0 && (halfSecCounter % 2 == 0 || pushNow)) {
      broadcastLocal(statusJson);
    }
    if (wsCloudConnected) {
      // real-time cloud feed: every 1 s during an alert, otherwise every postIntervalS
      uint32_t every = (currentAlert != ALERT_NONE) ? 2u : (uint32_t)cfg.postIntervalS * 2u;
      if (every < 2u) every = 2u;
      if ((halfSecCounter % every == 0) || pushNow) {
        pushNow = false;
        cloudSendStatus();
      }
    }
    if (halfSecCounter % 10 == 0) queueSerialTelemetry();   // every 5 s, drained non-blocking
    handleButtonEvents();
  }

  // ---- display (LED/buzzer are handled by outputTask) ----
  handleButtonEvents();
  static unsigned long lastUiMs = 0;
  uint32_t uiEvery = (currentAlert != ALERT_NONE || toastActive) ? 200 : 250;
  if (now - lastUiMs >= uiEvery) { lastUiMs = now; renderUI(); }
  delay(1);
}