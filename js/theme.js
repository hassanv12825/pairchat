// Light / dark mode. Runs before the page is drawn so there's no flash of the wrong colors.
// "auto" follows the phone's own setting. The choice is a display preference only.
(function () {
  var KEY = 'pairchat-theme';
  var media = matchMedia('(prefers-color-scheme: dark)');
  function current() { return localStorage.getItem(KEY) || 'auto'; }
  function apply() {
    var t = current();
    var root = document.documentElement;
    if (t === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', t);
    var dark = t === 'dark' || (t === 'auto' && media.matches);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#202c33' : '#008069');
  }
  apply();
  if (media.addEventListener) media.addEventListener('change', apply);
  window.pairchatTheme = {
    get: current,
    set: function (t) { localStorage.setItem(KEY, t); apply(); },
  };
})();
