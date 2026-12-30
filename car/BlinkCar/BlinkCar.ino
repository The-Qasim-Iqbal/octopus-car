// BlinkCar: Maker-ESP32 program for the blink-driven mecanum car.
// The phone app sends 4 bytes over Bluetooth: [op, power %, time ms low byte, time ms high byte]
//   op 0 = stop, 1 = forward, 2 = right, 3 = left, 9 = "still here"
// The car stops when the time is up, when the phone disconnects, or after 1.2 s of silence.
//
// Arduino IDE: install "esp32 by Espressif Systems" version 4.0.0 or newer in Boards Manager
// (its Bluetooth library changed in 4.0, so older versions will not work), choose "ESP32 Dev Module", then Upload.
// Set Tools > Partition Scheme to "Huge APP" first: the program is too big for the default setting.
// FIRST RUN: wheels off the ground. If a wheel turns the wrong way, flip its value in INVERT.

#include <Arduino.h>
#include <BLE.h>

// ---- settings to change ----
// Which motor terminal (M1..M4) drives which wheel, seen from above:
enum { FRONT_LEFT = 0, FRONT_RIGHT = 1, REAR_LEFT = 2, REAR_RIGHT = 3 };   // M1, M2, M3, M4
const bool INVERT[4] = {false, false, false, false};
const bool SLIDE_SIDEWAYS = true;     // true: right/left slide sideways. false: right/left turn on the spot.
const int  MAX_DUTY = 170;            // of 255. 9 V supply, 6 V motors: 170/255 x 9 V = 6 V. Do not raise it.
const int  RAMP_MS = 200;             // gentle start, so the power bank does not switch off
const int  MAX_MOVE_MS = 2000;        // longest move the car accepts
const int  SILENCE_MS = 1200;
// ----------------------------

const int PINS[4][2] = {{27, 13}, {4, 2}, {17, 12}, {14, 15}};   // Maker-ESP32 motor pins M1..M4
#define SVC_UUID "7b1d0001-5a3e-4c62-9f0b-2c6a51e0ca12"
#define CHR_UUID "7b1d0002-5a3e-4c62-9f0b-2c6a51e0ca12"

portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
volatile uint8_t  reqOp = 0, reqPow = 0;      // written by Bluetooth, read by loop()
volatile uint16_t reqMs = 0;
volatile bool     reqNew = false, linked = false, advertise = false;
volatile uint32_t lastHeard = 0;

int8_t   dirs[4] = {0, 0, 0, 0};
int      duty = 0;
uint32_t moveStart = 0, moveMs = 0;
bool     moving = false;

void pwmSetup(int pin, int ch) {
  ledcAttachChannel(pin, 20000, 8, ch);
}
void pwmWrite(int pin, int v) {
  ledcWrite(pin, v);
}
void wheel(int m, int v) {                    // v: -255..255
  if (INVERT[m]) v = -v;
  pwmWrite(PINS[m][0], v > 0 ? v : 0);
  pwmWrite(PINS[m][1], v < 0 ? -v : 0);
}
void stopAll() { moving = false; for (int m = 0; m < 4; m++) wheel(m, 0); }

void setDirs(int fl, int fr, int rl, int rr) { dirs[FRONT_LEFT] = fl; dirs[FRONT_RIGHT] = fr; dirs[REAR_LEFT] = rl; dirs[REAR_RIGHT] = rr; }

void startMove(uint8_t op, uint8_t pow, uint16_t ms) {
  if (op == 1) setDirs(1, 1, 1, 1);
  else if (op == 2) { if (SLIDE_SIDEWAYS) setDirs(1, -1, -1, 1); else setDirs(1, -1, 1, -1); }
  else if (op == 3) { if (SLIDE_SIDEWAYS) setDirs(-1, 1, 1, -1); else setDirs(-1, 1, -1, 1); }
  else return;
  duty = MAX_DUTY * min((int)pow, 100) / 100;
  moveMs = min((int)ms, MAX_MOVE_MS); moveStart = millis(); moving = true;
}

void onCommand(BLECharacteristic c, const BLEConnInfo &) {
  size_t n = 0; const uint8_t *d = c.getValue(&n);
  if (!d || n < 4) return;
  portENTER_CRITICAL(&mux);
  lastHeard = millis();
  if (d[0] == 0) { reqOp = 0; reqNew = true; }
  else if (d[0] <= 3 && !(reqNew && reqOp == 0)) { reqOp = d[0]; reqPow = d[1]; reqMs = d[2] | (d[3] << 8); reqNew = true; }   // never overwrite a waiting stop
  portEXIT_CRITICAL(&mux);
}
void onPhone(BLEServer, const BLEConnInfo &) { lastHeard = millis(); linked = true; }
void onPhoneGone(BLEServer, const BLEConnInfo &, uint8_t) { linked = false; advertise = true; }

void setup() {
  for (int m = 0; m < 4; m++) for (int k = 0; k < 2; k++) { pinMode(PINS[m][k], OUTPUT); digitalWrite(PINS[m][k], LOW); }
  for (int m = 0; m < 4; m++) for (int k = 0; k < 2; k++) pwmSetup(PINS[m][k], m * 2 + k);
  stopAll();
  Serial.begin(115200);
  bool ok = (bool)BLE.begin("BlinkCar");
  if (ok) {
    BLEServer srv = BLE.createServer();
    srv.onConnect(onPhone); srv.onDisconnect(onPhoneGone);
    BLEService svc = srv.createService(BLEUUID(SVC_UUID));
    BLECharacteristic chr = svc.createCharacteristic(BLEUUID(CHR_UUID), BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::ReadWriteOpen);
    chr.onWrite(onCommand);
    BLE.getAdvertising().addServiceUUID(BLEUUID(SVC_UUID));
    ok = (bool)srv.start() && (bool)BLE.getAdvertising().start();
  }
  if (!ok) { Serial.println("Bluetooth did not start. Press the reset button."); return; }
  Serial.println("BlinkCar ready");
}

void loop() {
  uint32_t now = millis();
  portENTER_CRITICAL(&mux);
  bool fresh = reqNew; uint8_t op = reqOp, pow = reqPow; uint16_t ms = reqMs; reqNew = false; uint32_t heard = lastHeard;
  portEXIT_CRITICAL(&mux);

  if (fresh && op == 0) { stopAll(); Serial.println("stop"); }
  else if (fresh && linked && !moving) { startMove(op, pow, ms); Serial.printf("move %d power %d%% for %d ms\n", op, pow, ms); }

  // signed difference: lastHeard can be a moment newer than now
  if (moving && (!linked || (int32_t)(now - heard) > SILENCE_MS || (int32_t)(now - moveStart) >= (int32_t)moveMs)) stopAll();
  if (moving) {
    int32_t t = max((int32_t)0, (int32_t)(now - moveStart));
    int v = duty * min(t, (int32_t)RAMP_MS) / RAMP_MS;
    for (int m = 0; m < 4; m++) wheel(m, dirs[m] * v);
  }
  if (advertise) { advertise = false; delay(200); BLE.getAdvertising().start(); }
  delay(5);
}
