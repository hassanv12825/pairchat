# PairChat 🔒

A private messenger for **two phones only**. Every message and picture is **end-to-end encrypted** on the phone before it's sent. Nobody else can read them, not even the server that passes them along.

- 💬 Looks like WhatsApp: your messages in **green** bubbles, your partner's in **grey**
- 🖼️ Send pictures (encrypted, with location data removed)
- 🏷️ Each phone picks its own nickname
- 🗑️ Press and hold your message → **Delete for everyone**
- 🧹 History stays on both phones until one of you taps **Clear chat**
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

**Phone 1**
1. Open your app link.
2. Add it to the home screen. iPhone: Share button → **Add to Home Screen**. Android: menu ⋮ → **Add to Home screen**. Then open PairChat from the new icon.
3. Type your nickname → **Create a new chat** → **Share invite**, and send it to the other phone (SMS, WhatsApp, e-mail…).

**Phone 2**
1. Open the invite link.
   - Android: type a nickname → **Join chat**. Then add it to the home screen from the menu.
   - iPhone: first add it to the Home Screen (Share → **Add to Home Screen**), open PairChat from the icon, then paste the invite and tap **Join chat**.

That's it. Once Phone 1 opens the app again, you're connected.

**Optional, but recommended:** tap your partner's name at the top. Both phones show a **safety code**. If the numbers are the same on both phones, your chat is 100% private.

---

## Good to know

- **Messages wait 12 hours, pictures 3 hours.** The free relay (ntfy.sh) only keeps them that long. If the other phone doesn't open PairChat in time, your phone **sends them again automatically** the next time you open the app. Messages that haven't arrived yet show one grey tick.
- **No notifications.** Open the app to see new messages.
- **The history lives on the phones themselves.** If you delete the app, or clear the browser's data, that phone's chat history and keys are gone. To start again, use menu ⋮ → **Unpair & delete everything** and send a new invite.
- **Daily limit:** the free relay allows about 250 messages per day per internet connection. That's plenty for two people, but two phones on the same Wi-Fi share it.
- **Delete for everyone** and **Clear chat** also reach the other phone through the relay. If that phone is offline for a long time, it happens the next time both of you are back in the app.

## How the privacy works (for the curious)

- When pairing, each phone makes its own secret key, and that key never leaves the phone. The phones combine their keys with a secret from the invite to get a shared **AES-256** key. The relay never sees it.
- The relay (ntfy.sh) only sees random-looking scrambled data at an unguessable address. It can't see text, pictures, nicknames, or even which message is a picture.
- Only the first phone that joins is accepted. Anyone else who gets the invite can't read anything.
- All encryption uses the phone browser's built-in Web Crypto. There are no extra libraries.

### Files

```
index.html, css/style.css   the screens and WhatsApp-like look
js/app.js                   the app (chat, pictures, delete, clear, pairing, resending)
js/crypto.js                end-to-end encryption
js/relay.js                 talks to the relay (only encrypted data)
js/store.js                 history and keys stored on the phone
js/config.js                relay address (no need to change)
sw.js, manifest.webmanifest, icons/   lets it install like an app
```
