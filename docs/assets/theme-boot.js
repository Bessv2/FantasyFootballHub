// Runs in <head>, before the stylesheet paints, so a saved theme (Midnight
// especially) never flashes the default palette first. app.js owns the picker.
try {
  var saved = localStorage.getItem('ffh-theme');
  if (saved === 'light' || saved === 'dark' || saved === 'midnight') {
    document.documentElement.dataset.theme = saved;
  }
} catch (e) { /* storage blocked: fall back to the OS preference */ }
