// Nothing to configure. PairChat works as-is.
//
// Messages travel through a free public relay (ntfy.sh). The relay only ever sees
// encrypted data, which it cannot read. It keeps messages waiting for 12 hours and
// pictures for 3 hours. If the other phone hasn't picked them up by then, the sending
// phone sends them again the next time PairChat is opened on it.
//
// (Advanced, optional: if you run your own ntfy server, put its address here.)
export const RELAY_URL = 'https://ntfy.sh';
