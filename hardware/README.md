# CropLink Cold-Chain Sensor Hardware (`ESP32`)

ESP32 firmware (`CropLink_Sensor.ino`, based on AgriGuard v4.3.4) connected to the **CropLink** cloud backend (`https://agrisphere-backend-vb4o.onrender.com`).

## Hardware & Pin Map
- **MCU:** ESP32 Dev Module
- **Gas Sensor:** MQ135 Analog Out → `GPIO 34` *(use 10k+20k voltage divider if powered from 5V)*
- **Temp & Humidity:** DHT11 Data → `GPIO 4`
- **OLED (128x64 SH1106 I2C):** `SDA = GPIO 21`, `SCL = GPIO 22`
- **Buttons:**
  - `BTN1 (GPIO 25)`: Short = Page / Dismiss Alert · Long = Crop Menu (`VEG`, `FRUIT`, `MILK`, `GRAIN`)
  - `BTN2 (GPIO 26)`: Short = Mute / Unmute Buzzer · Long = Calibrate (Temp + Gas)
  - `BTN3 (GPIO 27)`: Short = Display ON / OFF · Long = Reset Peaks
- **LEDs:** Red `GPIO 18`, Yellow `GPIO 17`, Green `GPIO 19`
- **Buzzer:** `GPIO 23`

## Default Cloud Config
- **Backend URL:** `https://agrisphere-backend-vb4o.onrender.com`
- **Ingest Endpoint:** `POST /api/v1/ingest` (`X-Device-Key` + `X-Device-Id`)
- **Default Device Key:** `croplink_V1.0` *(also accepts `agriguard_V1.0` or custom `DEVICE_API_KEY` env var on backend)*
- **Presets (`0..3`):** `0: VEG`, `1: FRUIT`, `2: MILK`, `3: GRAIN`
