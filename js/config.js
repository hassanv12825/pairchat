// Nothing to configure. PairChat works as-is.
//
// Messages travel through a free public relay (ntfy.sh). The relay only ever sees
// encrypted data, which it cannot read. It keeps messages waiting for 12 hours and
// pictures for 3 hours. If the other phone hasn't picked them up by then, the sending
// phone sends them again the next time PairChat is opened on it.
//
// (Advanced, optional: if you run your own ntfy server, put its address here.)
export const RELAY_URL = 'https://ntfy.sh';

// Voice calls: servers that help the two phones find a direct path to each other (STUN).
// They only learn each phone's internet address; they never handle the call's sound.
// (Advanced, optional: on some mobile networks phones can't reach each other directly.
// Adding a TURN server here fixes that. It passes the sound along but only sees encrypted data.
// Example: { urls: 'turn:turn.example.com:3478', username: '...', credential: '...' })
export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
];
