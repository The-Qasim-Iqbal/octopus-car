# Blink Car

A phone web app that reads a PiEEG Octopus 16 over Bluetooth, counts firm blinks and drives a small car.

1 blink = forward, 2 = right, 3 = left. The car only listens when "Blink control" is switched on.

- `index.html`, `app.js`, `style.css`: the app. On an iPhone, open it in the Bluefy browser.
- `detector.js`: packet parser and blink detector.
- `car/BlinkCar/BlinkCar.ino`: the program for the Maker-ESP32 on the car.

Signals are processed on the phone and are not uploaded. Hobby project, not a medical device.
