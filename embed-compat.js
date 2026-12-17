(() => {
  const hide = (name, value) => {
    try {
      Object.defineProperty(Navigator.prototype, name, {
        configurable: true,
        get() {
          return value;
        }
      });
    } catch {
      /* браузер не даёт подменить этот признак */
    }
  };

  hide('doNotTrack', null);
  hide('globalPrivacyControl', false);
})();
