/**
 * ============================================================================
 * FIRMWARE TIMBANGAN DIGITAL IOT - MODE HTTP/HTTPS LANGSUNG KE VERCEL
 * (ESP32 + LOADCELL HX711 -> https://domain-vercel-anda.vercel.app/api/scale/weight)
 * ============================================================================
 * Kelebihan mode ini:
 * - Tidak perlu menjalankan server lokal atau membuka port UDP 4210.
 * - ESP32 mengirim data berat langsung ke website Vercel via WiFi & HTTPS POST.
 * - Mendukung Auto-Order saat cucian stabil 2 detik & tombol Tare jarak jauh dari web.
 *
 * Komponen & Pinout (Sama persis dengan versi UDP):
 * - Modul HX711 Load Cell Amplifier:
 *     * VCC  -> 5V / 3.3V
 *     * GND  -> GND
 *     * DT   -> GPIO 21
 *     * SCK  -> GPIO 22
 * - Push Button Tare (Opsional) -> GPIO 4 (ke GND)
 * - LED Indikator Status        -> GPIO 2 (LED built-in)
 *
 * Library yang dibutuhkan (Install via Arduino Library Manager):
 * 1. "HX711" by Bogdan Necula
 * 2. "ArduinoJson" by Benoit Blanchon (Versi 6.x / 7.x)
 * 3. WiFi, WiFiClientSecure, HTTPClient (Bawaan ESP32 Board Core)
 * ============================================================================
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include "HX711.h"

// ----------------------------------------------------------------------------
// 1. KONFIGURASI JARINGAN WIFI & ENDPOINT VERCEL
// ----------------------------------------------------------------------------
const char* WIFI_SSID     = "NAMA_WIFI_LAUNDRY";       // Ganti dengan nama WiFi gerai
const char* WIFI_PASSWORD = "PASSWORD_WIFI";           // Ganti dengan password WiFi

// Ganti dengan URL website Vercel Anda (atau IP lokal http://192.168.1.100:3000/api/scale/weight)
const char* SERVER_URL    = "https://washyyy.vercel.app/api/scale/weight";

// Harus sama dengan SCALE_DEVICE_KEY di .env / Environment Variables Vercel
const char* DEVICE_ID     = "scale-01";
const char* DEVICE_KEY    = "smart-laundry-secret-key-2026";

// ----------------------------------------------------------------------------
// 2. KONFIGURASI PIN & KALIBRASI HX711
// ----------------------------------------------------------------------------
const int LOADCELL_DOUT_PIN = 21;
const int LOADCELL_SCK_PIN  = 22;
const int BUTTON_TARE_PIN   = 4;
const int LED_STATUS_PIN    = 2;

HX711 scale;

// Ubah faktor kalibrasi sesuai hasil kalibrasi beban acuan (misal 1 kg)
float CALIBRATION_FACTOR = -22800.0;

// Interval heartbeat HTTP saat berat tidak berubah (1500 ms agar hemat & tetap responsif)
const unsigned long HEARTBEAT_INTERVAL_MS = 1500;
const unsigned long MIN_SEND_INTERVAL_MS  = 500;

unsigned long lastSendTime = 0;
float lastSentWeight       = -1.0;
bool lastSentStable        = false;

// Variabel kestabilan berat
float previousWeight           = 0.0;
unsigned long stableStartTime  = 0;
bool isStableState             = false;

void connectToWiFi() {
  Serial.println("\n[WiFi] Menghubungkan ke: " + String(WIFI_SSID));
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    Serial.print(".");
    digitalWrite(LED_STATUS_PIN, !digitalRead(LED_STATUS_PIN));
    attempts++;
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n[WiFi] Terhubung! IP ESP32: " + WiFi.localIP().toString());
    digitalWrite(LED_STATUS_PIN, HIGH);
  } else {
    Serial.println("\n[WiFi] Gagal terhubung, akan dicoba ulang di loop.");
    digitalWrite(LED_STATUS_PIN, LOW);
  }
}

void doTare() {
  Serial.println("[HX711] Melakukan Tare (Reset ke 0 kg)...");
  scale.tare();
  previousWeight  = 0.0;
  isStableState   = false;
  stableStartTime = 0;
  Serial.println("[HX711] Titik nol berhasil disetel.");
}

void sendWeightToServer(float weightKg, bool stable) {
  if (WiFi.status() != WL_CONNECTED) return;

  WiFiClientSecure secureClient;
  secureClient.setInsecure(); // Mengizinkan koneksi HTTPS ke Vercel tanpa sertifikat manual

  HTTPClient http;
  if (String(SERVER_URL).startsWith("https://")) {
    http.begin(secureClient, SERVER_URL);
  } else {
    http.begin(SERVER_URL); // Jika tes ke server HTTP lokal
  }

  http.setTimeout(4000);
  http.addHeader("Content-Type", "application/json");

  StaticJsonDocument<256> doc;
  doc["device_id"] = DEVICE_ID;
  doc["key"]       = DEVICE_KEY;
  doc["weight"]    = round(weightKg * 100.0) / 100.0;
  doc["stable"]    = stable;
  doc["rssi"]      = WiFi.RSSI();

  String payload;
  serializeJson(doc, payload);

  int httpCode = http.POST(payload);
  if (httpCode > 0) {
    String responseBody = http.getString();
    Serial.printf("[HTTP %d] Berat: %.2f kg | Stabil: %s | Resp: %s\n",
                  httpCode, weightKg, stable ? "YA" : "TIDAK", responseBody.c_str());

    // Cek apakah ada perintah TARE jarak jauh dari dashboard web
    StaticJsonDocument<256> respDoc;
    DeserializationError err = deserializeJson(respDoc, responseBody);
    if (!err && respDoc["tare"] == true) {
      Serial.println("[REMOTE] Perintah TARE diterima dari dashboard web!");
      doTare();
      lastSentWeight = 0.0;
      lastSentStable = false;
    }
  } else {
    Serial.printf("[HTTP ERROR] Gagal kirim: %s\n", http.errorToString(httpCode).c_str());
  }

  http.end();
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  Serial.println("\n==================================================");
  Serial.println("  SMART LAUNDRY IOT SCALE - VERCEL HTTPS EDITION  ");
  Serial.println("==================================================");

  pinMode(LED_STATUS_PIN, OUTPUT);
  pinMode(BUTTON_TARE_PIN, INPUT_PULLUP);
  digitalWrite(LED_STATUS_PIN, LOW);

  scale.begin(LOADCELL_DOUT_PIN, LOADCELL_SCK_PIN);
  scale.set_scale(CALIBRATION_FACTOR);
  delay(500);
  doTare();

  connectToWiFi();
}

void loop() {
  // 1. Cek tombol fisik Tare
  if (digitalRead(BUTTON_TARE_PIN) == LOW) {
    delay(50);
    if (digitalRead(BUTTON_TARE_PIN) == LOW) {
      doTare();
      sendWeightToServer(0.0, false);
      while (digitalRead(BUTTON_TARE_PIN) == LOW) delay(10);
    }
  }

  // 2. Pastikan WiFi selalu terhubung
  if (WiFi.status() != WL_CONNECTED) {
    digitalWrite(LED_STATUS_PIN, LOW);
    WiFi.reconnect();
    delay(1500);
    return;
  } else {
    digitalWrite(LED_STATUS_PIN, HIGH);
  }

  // 3. Baca data berat dari loadcell HX711
  if (scale.is_ready()) {
    float currentWeight = scale.get_units(5);

    // Filter noise di sekitar 0 kg
    if (currentWeight < 0.02 && currentWeight > -0.05) {
      currentWeight = 0.0;
    }
    if (currentWeight < 0) currentWeight = 0.0;

    // 4. Deteksi stabilitas (selisih < 0.02 kg selama 2 detik dengan beban >= 0.10 kg)
    float delta = abs(currentWeight - previousWeight);
    if (delta < 0.02 && currentWeight >= 0.10) {
      if (stableStartTime == 0) {
        stableStartTime = millis();
      } else if (millis() - stableStartTime >= 2000) {
        isStableState = true;
      }
    } else {
      stableStartTime = 0;
      isStableState   = false;
      previousWeight  = currentWeight;
    }

    // 5. Kirim ke Vercel saat berubah signifikan, baru stabil, atau heartbeat berkala
    unsigned long now = millis();
    bool weightChanged   = abs(currentWeight - lastSentWeight) >= 0.03;
    bool stabilityChange = (isStableState != lastSentStable);
    bool heartbeatDue    = (now - lastSendTime >= HEARTBEAT_INTERVAL_MS);

    if ((now - lastSendTime >= MIN_SEND_INTERVAL_MS) && (weightChanged || stabilityChange || heartbeatDue)) {
      lastSendTime   = now;
      lastSentWeight = currentWeight;
      lastSentStable = isStableState;
      sendWeightToServer(currentWeight, isStableState);
    }
  }

  delay(25);
}
