// Sets the saved color theme before the page paints (no flash of the wrong colors).
try { document.documentElement.dataset.theme = localStorage.getItem('mf_theme') || 'gold'; } catch (_) {}
