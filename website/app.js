const $ = id => document.getElementById(id);
// always false: the script in <head> turns animations on for everyone
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const OUT = 'cubic-bezier(.22,1,.36,1)';

// run fn once, the first time el is well on screen (never on its own under reduced motion)
const onSeen = (el, fn) => {
  if (still) return;
  const io = new IntersectionObserver(e => {
    if (!e[0].isIntersecting) return;
    io.disconnect();
    fn();
  }, { threshold: .6 });
  io.observe(el);
};

// shards flying out of a point of an svg
const burst = (svg, x, y, { n = 16, far = 90, w = 14, h = 4, colour = '#8db0ff' } = {}) => {
  if (still) return;
  for (let i = 0; i < n; i++) {
    const a = 360 / n * i + Math.random() * 14, d = far * (.6 + Math.random() * .6);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('transform', `translate(${x} ${y}) rotate(${a})`);
    g.setAttribute('pointer-events', 'none');
    g.innerHTML = `<rect y="${-h / 2}" width="${w}" height="${h}" rx="${h / 2}" fill="${colour}"/>`;
    svg.append(g);
    g.firstChild.animate(
      [{ transform: `translateX(${far * .2}px)`, opacity: 1 }, { transform: `translateX(${d}px) scaleX(.2)`, opacity: 0 }],
      { duration: 500 + Math.random() * 250, easing: OUT, fill: 'forwards' },
    ).finished.then(() => g.remove());
  }
};

// Current section in the nav
(() => {
  const links = [...document.querySelectorAll('.nav__link')], hi = document.querySelector('.nav__hi');
  // the lit pill slides under the current link
  const slide = () => {
    const a = links.find(l => l.hasAttribute('aria-current')), p = hi.parentElement.getBoundingClientRect(), r = a?.getBoundingClientRect();
    hi.style.opacity = a ? 1 : 0;
    if (!a) return;
    hi.style.width = `${r.width}px`;
    hi.style.transform = `translateX(${r.left - p.left}px)`;
  };
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    links.forEach(l => l.hash === '#' + e.target.id ? l.setAttribute('aria-current', 'true') : l.removeAttribute('aria-current'));
    slide();
  }), { rootMargin: '-50% 0px' });
  document.querySelectorAll('main > section').forEach(s => io.observe(s));
  addEventListener('resize', slide);
  document.fonts?.ready.then(slide);
})();

// What to do with the file that is now downloading
(() => {
  const t = $('toast');
  let timer;
  document.querySelectorAll('a[download]').forEach(a => a.addEventListener('click', () => {
    t.hidden = false;
    t.textContent = 'Pobieranie rozpoczęte. Gdy Windows ostrzeże, kliknij „Więcej informacji”, potem „Uruchom mimo to”.';
    clearTimeout(timer);
    timer = setTimeout(() => { t.hidden = true; }, 12000);
  }));
})();

// Quick Boost demo: same four steps as the app
(() => {
  const li = [...$('steps').children], btn = $('b-go'), box = $('boost-v'), svg = box.firstElementChild, dkI = $('dk').querySelectorAll('.dk__i');
  const show = n => {
    li.forEach((x, i) => x.classList.toggle('on', i < n));
    $('b-p').style.strokeDashoffset = 100 - n * 25;
    dkI.forEach((x, i) => x.classList.toggle('on', i < n));
  };
  // the app's dock: its lightning starts the demo, a second click turns it off
  const state = (title, sub, on) => {
    $('dk-t').textContent = title;
    $('dk-s').textContent = sub;
    document.body.toggleAttribute('data-boost', on);
    $('dk-go').setAttribute('aria-pressed', on);
  };
  let busy = false;
  const go = () => {
    if (busy) return;
    let n = 0;
    busy = btn.disabled = $('dk-go').disabled = true;
    box.classList.add('run');
    $('dk').classList.add('run');
    state('Włączam Boost', 'To chwilę potrwa', false);
    show(0);
    $('b-s').textContent = 'Boost w toku…';
    const t = setInterval(() => {
      show(++n);
      burst(svg, 260, 260, { n: 10, far: 230, w: 26, h: 5 });
      if (n < 4) return;
      clearInterval(t);
      busy = btn.disabled = $('dk-go').disabled = false;
      box.classList.remove('run');
      $('dk').classList.remove('run');
      state('Boost włączony', 'Kliknij, aby wyłączyć', true);
      burst(svg, 260, 260, { n: 40, far: 420, w: 54, h: 9 });
      if (!still) $('bolt').animate([{ scale: 1 }, { scale: 1.35, offset: .3 }, { scale: 1 }], { duration: 600, easing: OUT });
      btn.textContent = 'Pokaż jeszcze raz';
      $('b-s').textContent = 'Gotowe. Możesz wejść do gry.';
    }, 700);
  };
  btn.addEventListener('click', go);
  $('dk-go').addEventListener('click', () => {
    if (!document.body.hasAttribute('data-boost')) return go();
    show(0);
    state('Boost wyłączony', 'Kliknij błyskawicę', false);
    $('b-s').textContent = 'To pokaz. Nic nie zmieni w komputerze.';
  });
  box.addEventListener('click', go);
  onSeen(box, go);
  if (still) return;
  box.addEventListener('pointermove', e => {
    const r = box.getBoundingClientRect();
    box.style.setProperty('--px', (e.clientX - r.left) / r.width - .5);
    box.style.setProperty('--py', (e.clientY - r.top) / r.height - .5);
  });
  box.addEventListener('pointerleave', () => { box.style.setProperty('--px', 0); box.style.setProperty('--py', 0); });
})();

// Modes: the gauge revs up when its card is chosen or hovered
document.querySelectorAll('.mode').forEach(m => {
  if (still) return;
  const arc = m.querySelector('[pathLength]'), p = parseFloat(arc.getAttribute('stroke-dasharray'));
  let run;
  const rev = () => {
    if (run?.playState === 'running') return;
    run = arc.animate([{ strokeDasharray: '0 200' }, { strokeDasharray: `${Math.min(100, p + 8)} 200`, offset: .7 }, { strokeDasharray: `${p} 200` }], { duration: 900, easing: OUT });
  };
  m.addEventListener('change', () => { rev(); m.classList.remove('flash'); void m.offsetWidth; m.classList.add('flash'); });
  m.addEventListener('pointerenter', rev);
});

// Smart Scan: a beam uncovers the result
(() => {
  const f = $('scan'), btn = $('s-go'), st = $('s-s'), parts = ['Wydajność', 'Dysk', 'Ping', 'Ustawienia'];
  let busy = false;
  const go = () => {
    if (busy) return;
    let n = 0;
    busy = btn.disabled = true;
    f.classList.add('run');
    st.textContent = parts[0] + '…';
    const t = setInterval(() => {
      if (++n < 4) { st.textContent = parts[n] + '…'; return; }
      clearInterval(t);
      busy = btn.disabled = false;
      f.classList.remove('run');
      st.textContent = 'Skan zakończony';
    }, 650);
  };
  btn.addEventListener('click', go);
  onSeen(f, go);
})();

// Memory map: --a is the cell before the game starts, --b after; the pointer sweeps background cells away
(() => {
  const box = $('mem'), btn = $('m-go'), svg = $('m-s'), GAME = '#5b8cff', BG = '#4a5a86', FREE = '#18233f';
  let h = '', swept = 0;
  for (let x = 0; x < 32; x++) for (let y = 0; y < 11; y++) {
    const r = (x * 73 + y * 151 + x * y * 37) % 100;
    const a = r < 64 ? BG : FREE, b = x < 17 || (x < 20 && r < 50) ? GAME : r < 14 ? BG : FREE;
    h += `<rect x="${x * 40 + 4}" y="${y * 40 + 4}" width="32" height="32" rx="7" data-s="${(a === BG ? 'a' : '') + (b === BG ? 'b' : '')}" style="--x:${x};--a:${a};--b:${b}"/>`;
  }
  svg.innerHTML = h;
  const cells = [...svg.children];
  const note = () => { $('m-n').textContent = swept ? `Zwolnione kratki: ${swept}` : 'Przejedź po mapie, aby zwolnić pamięć'; };
  btn.addEventListener('click', () => {
    btn.textContent = box.classList.toggle('on') ? 'Zamknij grę' : 'Uruchom grę';
    cells.forEach(c => c.classList.remove('f'));
    swept = 0;
    note();
  });
  const sweep = e => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const key = box.classList.contains('on') ? 'b' : 'a';
    const cx = Math.floor(p.x / 40), cy = Math.floor(p.y / 40);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      const c = x >= 0 && x < 32 && y >= 0 && y < 11 && cells[x * 11 + y];
      if (!c || !c.dataset.s.includes(key) || c.classList.contains('f')) continue;
      c.classList.add('f');
      swept++;
      if (!still) c.animate([{ fill: '#b4ccff', scale: 1.3 }, { scale: 1 }], { duration: 450, easing: OUT });
    }
    note();
  };
  svg.addEventListener('pointermove', sweep);
  svg.addEventListener('pointerdown', sweep);
})();

// Game presets, decoded letter by letter
(() => {
  const CH = 'ABCDEFGHKLMNOPRSTUWXYZ0123456789+-_', ids = ['g-n', 'g-p', 'g-a', 'g-o'], card = $('g-n').closest('.preset');
  let raf;
  $('gf').addEventListener('change', e => {
    const i = e.target, to = [i.nextElementSibling.textContent, i.dataset.p, i.dataset.a, i.dataset.o];
    const write = k => ids.forEach((id, j) => {
      const t = to[j], n = Math.floor(t.length * k);
      $(id).textContent = t.slice(0, n) + [...t.slice(n)].map(c => c === ' ' ? c : CH[Math.random() * CH.length | 0]).join('');
    });
    cancelAnimationFrame(raf);
    if (still) return write(1);
    card.setAttribute('aria-busy', 'true');
    const t0 = performance.now();
    const tick = now => {
      const k = Math.min(1, (now - t0) / 450);
      write(k);
      if (k < 1) raf = requestAnimationFrame(tick);
      else card.removeAttribute('aria-busy');
    };
    raf = requestAnimationFrame(tick);
  });
})();

// Crosshair and the 15-second range
(() => {
  const f = $('xh'), xo = $('xo'), box = $('range'), svg = $('rs'), tgs = $('tgs');

  const val = n => f.querySelector(`[name=${n}]:checked, [name=${n}][type=range]`).value;
  const cross = () => {
    const z = +val('z'), g = 5, c = val('c');
    const d = {
      cross: `<path d="M${-g - z} 0H${-g}M${g} 0H${g + z}M0 ${g}V${g + z}M0 ${-g - z}V${-g}"/>`,
      dot: `<circle r="${z / 3}" fill="${c}"/>`,
      circle: `<circle r="${z}"/><circle r="2" fill="${c}"/>`,
      chevron: `<path d="M${-z} ${z}L0 0L${z} ${z}"/>`,
    }[val('s')];
    xo.setAttribute('stroke', c);
    xo.innerHTML = `<g><g stroke="#000" stroke-opacity=".7" stroke-width="6">${d}</g>${d}</g>`;
  };
  f.addEventListener('input', cross);
  cross();

  let best = 0;
  try { best = +localStorage.getItem('range-best') || 0; } catch {}
  $('r-b').textContent = best;

  let on = false, hits = 0, shots = 0, end = 0, last = 0, t;
  const at = e => new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  const aim = p => xo.setAttribute('transform', `translate(${p.x} ${p.y})`);
  // only the part of the scene that "slice" leaves visible
  const area = () => {
    const r = box.getBoundingClientRect();
    return [at({ clientX: r.left, clientY: r.top }), at({ clientX: r.right, clientY: r.bottom })];
  };

  // targets shrink with every hit and start moving after the fifth
  const spawn = () => {
    const [a, b] = area(), r = Math.max(20, 36 - hits), m = r + 14, v = hits < 5 ? 0 : Math.min(260, 60 + hits * 10), d = Math.random() * 6.28;
    const rnd = (lo, hi) => lo + Math.random() * (hi - lo);
    t = { r, x: rnd(a.x + m, b.x - m), y: rnd(a.y + m, b.y - m), vx: Math.cos(d) * v, vy: Math.sin(d) * v };
    tgs.innerHTML = `<g transform="translate(${t.x} ${t.y})"><g class="tg"><circle r="${r}" fill="#ff6b4a"/><circle r="${r * .35}" fill="#ffd9ce"/></g></g>`;
  };

  const stop = () => {
    on = false;
    box.classList.remove('on');
    tgs.innerHTML = '';
    aim({ x: -200, y: -200 });
    const record = hits > best;
    if (record) {
      best = hits;
      $('r-b').textContent = best;
      try { localStorage.setItem('range-best', best); } catch {}
      burst(svg, 640, 210, { n: 44, far: 420, w: 40, h: 8, colour: '#5b8cff' });
    }
    $('r-s').innerHTML = `<b>${hits}</b> ${record ? 'Nowy rekord' : 'Trafienia'}${shots ? `, celność ${Math.round(hits / shots * 100)}%` : ''}`;
    $('r-go').textContent = 'Zagraj jeszcze raz';
  };

  const frame = now => {
    if (!on) return;
    const left = end - now, dt = Math.min(.05, (now - last) / 1000);
    last = now;
    $('r-t').textContent = `${Math.max(0, Math.ceil(left / 1000))} s`;
    if (left <= 0) return stop();
    if (t.vx || t.vy) {
      const [a, b] = area();
      t.x += t.vx * dt; t.y += t.vy * dt;
      if (t.x < a.x + t.r) t.vx = Math.abs(t.vx); else if (t.x > b.x - t.r) t.vx = -Math.abs(t.vx);
      if (t.y < a.y + t.r) t.vy = Math.abs(t.vy); else if (t.y > b.y - t.r) t.vy = -Math.abs(t.vy);
      tgs.firstChild.setAttribute('transform', `translate(${t.x} ${t.y})`);
    }
    requestAnimationFrame(frame);
  };

  $('r-go').addEventListener('click', () => {
    const idle = !on;
    on = true; hits = shots = 0; last = performance.now(); end = last + 15000;
    box.classList.add('on');
    $('r-h').textContent = 0;
    $('r-s').textContent = '';
    spawn();
    if (idle) requestAnimationFrame(frame);
  });
  svg.addEventListener('pointermove', e => { if (on) aim(at(e)); });
  svg.addEventListener('pointerdown', e => {
    if (!on) return;
    const p = at(e);
    shots++;
    aim(p);
    if (!still) xo.firstChild.animate([{ transform: 'scale(1.5)' }, { transform: 'none' }], { duration: 180, easing: OUT });
    if (Math.hypot(p.x - t.x, p.y - t.y) > t.r) return;
    $('r-h').textContent = ++hits;
    burst(svg, t.x, t.y, { colour: '#ff6b4a' });
    spawn();
  });
})();

// The closing wordmark lifts under the pointer
(() => {
  const svg = $('word'), ps = [...svg.children];
  if (still) return;
  const wave = x => ps.forEach(p => {
    const b = p.getBBox(), d = Math.abs(b.x + b.width / 2 - x);
    p.style.translate = `0 ${-2.6 * Math.max(0, 1 - d / 34)}px`;
  });
  svg.addEventListener('pointermove', e => {
    const r = svg.getBoundingClientRect();
    wave((e.clientX - r.left) / r.width * 131);
  });
  svg.addEventListener('pointerleave', () => wave(-999));
})();
