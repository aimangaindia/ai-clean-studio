/* flow.js — guided 4-step experience on app.html: photo/video tabs, progress stepper, plain-language tips,
   and showing the later steps only when they are relevant. Reads the page state only; processing lives in script.js/api.js. */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  function showTab(which) {
    const vid = which === 'video';
    $('#image').hidden = vid; $('#video').hidden = !vid;
    $('#tabImage').classList.toggle('active', !vid); $('#tabVideo').classList.toggle('active', vid);
    $('#tabImage').setAttribute('aria-pressed', String(!vid)); $('#tabVideo').setAttribute('aria-pressed', String(vid));
  }
  window.showTab = showTab;
  const TIPS = {
    1: 'Choose a photo or a video. It opens right here on your device, nothing is uploaded.',
    2: 'Cover the watermark: paint over it with the brush, or press “Find the watermark for me” and add the suggestion. Zoom in for small marks.',
    3: 'Tick the box that you own this file, then press “Remove watermark”.',
    4: 'Done! Download your file below. Use the slider to compare before and after.',
  };
  function state() {
    const uploaded = !$('#imgEditor').hidden || !$('#vidWork').hidden;
    const result = !$('#dlCard').hidden;
    const hint = ($('#startHint').textContent || '').trim();
    const needsMark = /^(Select|Grab|Add at least|Upload)/.test(hint);
    const busy = /^A job is running/.test(hint) || /^(queued|preparing|detecting|processing|reconstructing|finalizing)/i.test(($('#statusBadge').textContent || '').trim());
    return { uploaded, result, step: result ? 4 : !uploaded ? 1 : needsMark ? 2 : 3, busy };
  }
  let last = '';
  function tick() {
    const s = state(), key = JSON.stringify(s); if (key === last) return; last = key;
    document.querySelectorAll('#stepper li').forEach((li) => {
      const n = +li.dataset.s; li.classList.toggle('done', n < s.step || (n === 4 && s.result)); li.classList.toggle('active', n === s.step && !(s.result && n === 4));
      if (n === s.step) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    $('#stepTip').textContent = s.busy ? 'Working on it… keep this tab open. Videos are processed in real time.' : TIPS[s.step];
    $('#step3').hidden = !s.uploaded;
    $('#resultSection').hidden = !s.result;
  }
  function init() {
    $('#tabImage').onclick = () => showTab('image'); $('#tabVideo').onclick = () => showTab('video'); showTab('image');
    tick(); setInterval(tick, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
