const picker = document.querySelector('select');
picker.addEventListener('change', () => {
  try { localStorage.setItem('language', picker.value); } catch {}
  location.assign(picker.dataset.page + '?lang=' + encodeURIComponent(picker.value));
});
try {
  const lang = localStorage.getItem('language');
  if (!location.search && lang && lang !== picker.value &&
      Array.from(picker.options).some(option => option.value === lang)) {
    location.replace(picker.dataset.page + '?lang=' + encodeURIComponent(lang));
  }
} catch {}
for (const button of document.querySelectorAll('button')) {
  const label = button.textContent;
  button.addEventListener('click', async () => {
    const source = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(source.textContent);
      button.textContent = button.dataset.done;
      setTimeout(() => { button.textContent = label; }, 1800);
    } catch {
      window.getSelection()?.selectAllChildren(source);
    }
  });
}
