# Lookout

Lookout turns an old Android phone into a private security camera that you can watch from your main phone, on Wi-Fi or on mobile data.

- **Live video and sound** go straight from one phone to the other over WebRTC. The stream is encrypted end to end, and nothing passes through a server or gets stored on one.
- **Pairing** works by scanning a QR code. Only phones that know the **PIN** can watch, and the camera locks for 10 minutes after 5 wrong PINs.
- **Two-way talk**: listen to the room, or speak through the old phone's speaker.
- **Remote controls**: flip between front and back camera, turn the torch on or off, zoom, and switch between Low, Medium and High quality.
- **Motion detection** sends a photo to your **Telegram bot**. You can also send these commands to the bot: `/snap`, `/status`, `/arm`, `/disarm`.
- **Alerts** go to Telegram when the camera loses power or its battery runs low.

## Setup

1. Host this folder on HTTPS. GitHub Pages works: phone cameras only run on secure pages.
2. On the old phone, open the site in Chrome. Tap **Use this phone as the camera**, set a name and PIN, then tap **Save and start**.
3. On your main phone, scan the code that appears when you tap **Pair a phone**, then enter the PIN.
4. Keep the old phone plugged in, with the page open on screen. Turn on **Developer options → Stay awake**.

## If it won't connect on mobile data

Some mobile networks block direct phone-to-phone video. To get around this, create a free TURN relay (Metered.ca or Cloudflare Calls) and paste its ICE servers array into the camera's **Advanced** settings. Then pair your phone again so it receives the relay settings too.

## Test on a PC

Open `camera.html?demo=1` to run a fake animated camera, then open its pairing link in another tab.
