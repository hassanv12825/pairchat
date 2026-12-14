# PairChat 🔒

A private messenger for **two phones only**. Every message and picture is **end-to-end encrypted** on the phone before it's sent. Nobody else can read them, not even the server that passes them along.

- 💬 Looks like WhatsApp: your messages in **green** bubbles, your partner's in **grey**
- 🖼️ Send pictures (encrypted, with location data removed)
- 🗑️ Press and hold your message → **Delete for everyone**
- 🌙 **Dark mode**: follows your phone's setting automatically, or switch it in the menu ⋮ → **Dark mode** (Auto / On / Off)
- 🔔 **Notifications** when a message arrives while PairChat is in the background
- 💨 **Nothing is kept:** when either of you closes the app, the conversation is erased on both phones and each phone gets a new chat code
- 🧹 **Clear chat** erases the messages on both phones while you stay connected
- ✔ One grey tick = sent, two blue ticks = arrived on your partner's phone
- ✨ **No accounts and nothing to configure**

---

## Put it online (once, about 5 minutes)

1. Sign in to <https://github.com> and click **New repository** (the **+** at the top right).
2. Name it `pairchat`, choose **Public**, and click **Create repository**.
3. Click **uploading an existing file**, drag in **all the files and folders** from this project, then click **Commit changes**.
4. Open **Settings → Pages**. Under *Branch*, pick **main**, then **Save**.
5. Wait 1–2 minutes. Your app is at `https://YOUR-GITHUB-NAME.github.io/pairchat/`

## Start chatting

1. Open your app link. You immediately see **your chat code**.
2. Tap **Share my code** and send it to your partner (SMS, WhatsApp, e-mail…).
3. Your partner just opens the link, and they're connected. Or they open PairChat, paste your code under *“Got a code from your partner?”* and tap **Join partner’s chat**.
4. You're connected. Chat away. 🎉

**Optional, but recommended:** tap **Partner** at the top. If the **safety code** is the same on both phones, your chat is 100% private.

Tip: add PairChat to your home screen so it opens like an app. iPhone: Share → **Add to Home Screen**. Android: menu ⋮ → **Add to Home screen**.

---

## How "nothing is kept" works

- Messages and pictures exist **only while the app is open**. Nothing is written to the phone's storage.
- **When either of you closes PairChat**, the other phone is told right away. Its conversation is erased, it shows *“Your partner left. The conversation was erased.”*, and it shows a new code. To chat again, send each other the new code.
- **Switching to another app for a moment** (for example to send the code) does **not** end the chat.
- **If the phone closes PairChat silently** (phones sometimes do this to apps left in the background), the goodbye is sent the next time that phone opens PairChat. Until then the other phone may still show the chat, but nothing more can reach the phone that's gone.
- **Disconnect:** menu ⋮ → **Disconnect & erase chat** ends it on purpose, the same way.

## Notifications 🔔

1. In the chat, tap **Turn on** in the bar at the top, or menu ⋮ → **Turn on notifications**, then allow.
2. If you're in another app when a message arrives, you get a notification **“PairChat: 💬 New message”** or **“PairChat: 📷 Photo”**. Tap it to go back to the chat.

- **iPhone:** notifications only work when PairChat is opened from the **Home Screen** (Share → **Add to Home Screen**). Apple's rule; needs iOS 16.4 or newer.
- The notification never contains the message text. The relay only learns "there's a new message", nothing else.
- Your partner's phone sends the notification only if you haven't seen the message within a few seconds, and at most once a minute.
- **Closing** PairChat still ends the chat. Notifications are for when it's in the background.

## Voice calls 📞

1. In the chat, tap the **phone icon** at the top. The first time, allow PairChat to use the **microphone**.
2. Your partner's phone rings with **Accept** and **Decline**. If PairChat is in the background and notifications are on, they get **“📞 Incoming voice call”**.
3. During the call you can tap **Mute**, or tap the **arrow** (top left) to go back to the chat and keep texting. Tap the green bar to return to the call.

- **Choose where the sound plays:** during a call tap **🔊 Audio** to pick the phone speaker, earpiece, headphones or Bluetooth (for example AirPods). PairChat remembers your choice for the next call.
  - Works on **iPhone with iOS 18.4 or newer** and on computers.
  - **Android:** Chrome on Android doesn't let websites choose (an Android limitation). The phone decides: connect headphones or Bluetooth and the sound moves there automatically. The Audio button explains this.
- **Screen at your ear:** web apps aren't allowed to use the phone's proximity sensor (no phone browser offers it), so PairChat does the next best thing:
  - Tap **Screen off** (top right during a call) to make the screen completely black. Touches are ignored, so your ear can't press buttons. **Slide the arrow** at the bottom to turn it back on.
  - If your cheek or ear touches the screen during a call, it turns black **by itself**, before anything gets pressed.
  - The screen stays lit underneath (just black) so the call keeps running; on most modern phones a black screen uses almost no battery.
- Each call shows in the chat, for example *“📞 Voice call · 2:31”* or *“📞 Missed voice call”*.
- Closing PairChat (or Disconnect) also ends a call.
- **If a call says it couldn't connect:** some mobile networks block direct phone-to-phone connections. Try again with **both phones on Wi-Fi**.
- During a call the two phones connect **directly**, so each phone can see the other's internet (IP) address. This is normal for calls.

## Good to know

- Messages sent while your partner is briefly in another app arrive when they come back. One grey tick = sent, two blue ticks = arrived.
- The free relay (ntfy.sh) allows about 250 messages per day per internet connection.
- The relay may hold the scrambled messages for up to 12 hours (pictures 3 hours). Without the keys, which are erased when the chat ends, nobody can ever unscramble them.

## How the privacy works (for the curious)

- When pairing, each phone makes its own secret key, and that key never leaves the phone. The phones combine their keys with a secret from the invite to get a shared **AES-256** key. The relay never sees it.
- The relay (ntfy.sh) only sees random-looking scrambled data at an unguessable address. It can't see text, pictures, or even which message is a picture.
- **Two phones maximum.** A code works only for the first phone that joins. If a third phone uses the same code or link while two are connected, it's told *“That chat is already full”* and can't read or send anything.
- **Calls are end-to-end encrypted too.** The sound goes straight from phone to phone and is always encrypted (WebRTC's DTLS-SRTP). To start a call, the phones swap the fingerprints of their call encryption keys **inside the same AES-256 encrypted chat channel**, so nobody in between can listen in or pretend to be your partner. The free helper servers that let phones find each other (STUN) only learn your internet address. They never handle the sound.
- All encryption uses the phone browser's built-in Web Crypto. There are no extra libraries.

### Files

```
index.html, css/style.css   the screens and WhatsApp-like look
js/app.js                   the app (chat, pictures, delete, clear, pairing, resending)
js/crypto.js                end-to-end encryption
js/relay.js                 talks to the relay (only encrypted data)
js/push.js                  turns notifications on/off
js/call.js                  voice calls
js/theme.js                 dark mode
js/store.js                 phone storage (only what's needed to say goodbye)
js/config.js                relay + call-helper addresses (no need to change)
sw.js, manifest.webmanifest, icons/   lets it install like an app
```
