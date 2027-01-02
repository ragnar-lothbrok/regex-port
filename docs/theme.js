/* The light and dark switch. It follows the system until you press it, and the choice is not stored. */
(() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const buttons = document.querySelectorAll('.theme-switch');
  const dark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : system.matches);
  const label = () => buttons.forEach((b) => (b.textContent = dark() ? 'Light pages' : 'Dark pages'));
  buttons.forEach((b) => {
    b.hidden = false;
    b.addEventListener('click', () => {
      root.dataset.theme = dark() ? 'light' : 'dark';
      label();
    });
  });
  system.addEventListener('change', label);
  label();
})();
