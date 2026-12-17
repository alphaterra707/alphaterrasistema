(() => {
  try {
    if (sessionStorage.getItem('__dxn_local_login_pending') !== '1') return;
    sessionStorage.removeItem('__dxn_local_login_pending');
    window.__dxnLastLoginAlert = '';
    const originalAlert = window.alert;
    window.alert = function (msg) {
      window.__dxnLastLoginAlert = String(msg ?? '');
    };
    window.addEventListener(
      'DOMContentLoaded',
      () => {
        setTimeout(() => {
          window.alert = originalAlert;
        }, 1500);
      },
      { once: true }
    );
  } catch {
    // Ignorar si sessionStorage no está disponible.
  }
})();
