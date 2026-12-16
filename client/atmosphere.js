const names = ['', '喝彩', '满场', '沸腾', '万众倾心'];

export class AtmosphereEffects {
  constructor({engine = () => null, base = document.baseURI} = {}) {
    this.engine = engine;
    this.base = new URL('effects/', base);
    this.performance = null;
    this.level = 0;
    this.seen = new Set();
    this.sounds = new Map();
  }

  sync(value) {
    if (!value?.performance || !value.level) {
      this.clear();
      return;
    }
    if (this.performance !== value.performance) {
      this.clear();
      this.performance = value.performance;
    }
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'atmosphere-overlay';
      this.el.setAttribute('aria-hidden', 'true');
      this.el.innerHTML = '<div class="atmosphere-aura"></div><div class="atmosphere-bubbles"></div><div class="atmosphere-burst"><div class="atmosphere-ring"></div><span></span><div class="atmosphere-mascots"></div></div>';
      document.body.append(this.el);
    }
    if (this.level !== value.level) {
      this.level = value.level;
      this.el.dataset.level = value.level;
      const bubbles = Array.from({length: [0, 10, 16, 24, 30][value.level]}, (_, index) => {
        const bubble = document.createElement('i');
        const x = index % 2 ? 94 + index % 5 : index % 6;
        bubble.style.cssText = `--x:${x}%;--delay:${-index * .83}s;--travel:${5 + index % 5}s;--size:${5 + index * 7 % 14}px`;
        return bubble;
      });
      this.el.querySelector('.atmosphere-bubbles').replaceChildren(...bubbles);
    }
    const burst = value.burst;
    if (!burst || burst.level !== value.level || burst.ageMs > 7000) return;
    const key = 'han-atmosphere:' + value.performance + ':' + burst.id;
    let remembered = false;
    try { remembered = sessionStorage.getItem(key) === '1'; } catch {}
    if (remembered || this.seen.has(key)) return;
    this.seen.add(key);
    try { sessionStorage.setItem(key, '1'); } catch {}

    this.burstId = burst.id;
    this.el.classList.remove('celebrating');
    const mascots = this.el.querySelector('.atmosphere-mascots');
    mascots.replaceChildren(...Array.from({length: value.level}, (_, index) => {
      const mascot = new Image();
      mascot.alt = '';
      mascot.src = new URL('cheer.gif', this.base).href;
      mascot.style.setProperty('--order', index);
      return mascot;
    }));
    this.el.querySelector('.atmosphere-burst span').textContent = names[value.level];
    void this.el.offsetWidth;
    this.el.classList.add('celebrating');
    clearTimeout(this.burstTimer);
    this.burstTimer = setTimeout(() => {
      this.el?.classList.remove('celebrating');
      mascots.replaceChildren();
    }, 1750);
    void this.sound(value.level, burst.id);
  }

  warm() {
    const mascot = new Image();
    mascot.src = new URL('cheer.gif', this.base).href;
    for (let level = 1; level <= 4; level++) void this.load(level).catch(() => {});
  }

  load(level) {
    if (!this.sounds.has(level)) {
      const loading = fetch(new URL(`level-${level}.wav`, this.base)).then(response => {
        if (!response.ok) throw new Error('音效无法加载');
        return response.arrayBuffer();
      }).catch(error => {
        this.sounds.delete(level);
        throw error;
      });
      this.sounds.set(level, loading);
    }
    return this.sounds.get(level);
  }

  async sound(level, burstId) {
    const engine = this.engine();
    const context = engine?.ctx;
    if (!context || context.state !== 'running' || !engine.master) return;
    try {
      const audio = await this.load(level);
      const buffer = await context.decodeAudioData(audio.slice(0));
      if (this.burstId !== burstId || !this.el?.classList.contains('celebrating')) return;
      this.stopSound();
      const source = context.createBufferSource();
      const gain = context.createGain();
      gain.gain.value = .21;
      source.buffer = buffer;
      source.connect(gain);
      gain.connect(engine.master);
      source.onended = () => gain.disconnect();
      this.soundSource = source;
      source.start();
    } catch {}
  }

  stopSound() {
    try { this.soundSource?.stop(); } catch {}
    this.soundSource = null;
  }

  clear() {
    clearTimeout(this.burstTimer);
    this.el?.remove();
    this.el = null;
    this.performance = null;
    this.level = 0;
    this.burstId = null;
    this.stopSound();
  }
}
