/* Mobile menu toggle for the static pages (index.html, about.html). */
(function () { const t = document.getElementById('navToggle'), l = document.getElementById('navLinks'); if (!t || !l) return;
  t.addEventListener('click', () => { const o = l.classList.toggle('open'); t.setAttribute('aria-expanded', String(o)); });
  l.addEventListener('click', (e) => { if (e.target.closest('a')) { l.classList.remove('open'); t.setAttribute('aria-expanded', 'false'); } }); })();
