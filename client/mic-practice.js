const groups = [
  ['混音', [
    ['vocal', '人声', 0, 2, .01, 1, '%'],
    ['backing', '练习伴奏', 0, 1.5, .01, .65, '%'],
    ['reverb', '混响', 0, .6, .01, .15, '%'],
    ['noise', '降噪', 0, 1, .01, 0, '%'],
  ]],
  ['动态、均衡与同步', [
    ['threshold', '压缩阈值', -36, 0, 1, -18, ' dB'],
    ['ratio', '压缩比例', 1, 8, .5, 2, ':1'],
    ['attack', '起音', 1, 100, 1, 20, ' ms'],
    ['release', '释放', 30, 1000, 10, 120, ' ms'],
    ['highpass', '高通', 0, 250, 5, 80, ' Hz'],
    ['low', '低频', -12, 12, .5, 0, ' dB'],
    ['mid', '中频', -12, 12, .5, 0, ' dB'],
    ['high', '高频', -12, 12, .5, 0, ' dB'],
    ['limit', '限幅', .5, .98, .01, .92, '%'],
    ['offset', '人声提前', -1000, 1000, 5, 0, ' ms'],
  ]],
];
const amount = (value, unit) => (unit === '%' ? Math.round(value * 100) : value) + unit;
const slider = ([key, label, min, max, step, value, unit]) => `<label><span>${label}
  <output>${amount(value, unit)}</output></span>
  <input type="range" name="${key}" min="${min}" max="${max}" step="${step}" value="${value}" data-practice-unit="${unit}">
</label>`;

export function practiceMarkup() {
  return `<div class="stack mic-practice">
    <p class="muted">说一句话或唱几秒，只有你自己能听到。</p>
    <canvas id="mic-wave" width="600" height="132" role="img" aria-label="麦克风波形"></canvas>
    <div id="mic-test-status" role="status">准备好后开始试麦</div>
    <button class="primary" type="button" data-practice="record">录一段试麦</button>
    <div class="row practice-playback">
      <button class="secondary" type="button" data-practice="raw" disabled>听原声</button>
      <button class="secondary" type="button" data-practice="mix" disabled>听调音后</button>
    </div>
    <details class="practice-controls">
      <summary>调音试听</summary>
      <div class="stack">
        <p class="muted">调好后点「听调音后」，只作用于这次试听。</p>
        <div class="presets">
          <button class="secondary" type="button" data-practice="natural">自然</button>
          <button class="secondary" type="button" data-practice="pop">流行</button>
          <button class="secondary" type="button" data-practice="ballad">抒情</button>
        </div>
        <div class="sliders">${groups[0][1].map(slider).join('')}</div>
        <details><summary>${groups[1][0]}</summary><div class="sliders">${groups[1][1].map(slider).join('')}</div></details>
      </div>
    </details>
  </div>`;
}

const presets = {
  natural: {vocal: 1, backing: .65, reverb: .12, noise: 0, threshold: -18, ratio: 2},
  pop: {vocal: 1.1, backing: .65, reverb: .22, noise: .08, threshold: -18, ratio: 2.5},
  ballad: {vocal: 1.1, backing: .6, reverb: .32, noise: .03, threshold: -20, ratio: 2},
};

function mixPractice(pcm, rate, parameters) {
  const {vocal, backing, reverb, noise, threshold, ratio, attack, release, highpass, low, mid, high, limit, offset} = parameters;
  const mixed = new Float32Array(pcm.length + Math.round(rate * .65));
  const ring = new Float32Array(Math.round(rate * .5));
  const hiPass = Math.exp(-2 * Math.PI * highpass / rate);
  const bass = 1 - Math.exp(-2 * Math.PI * 250 / rate);
  const bassGain = 10 ** (low / 20) - 1, highGain = 10 ** (high / 20) - 1, midGain = 10 ** (mid / 40);
  const ceiling = 10 ** (threshold / 20), rising = 1 - Math.exp(-1000 / (rate * attack));
  const falling = 1 - Math.exp(-1000 / (rate * release)), advance = Math.round(offset * rate / 1000);
  let previous = 0, filtered = 0, bassValue = 0, envelope = 0, gate = 1, noiseEnvelope = 0;
  for (let index = 0; index < mixed.length; index++) {
    const raw = pcm[index + advance] ?? 0;
    filtered = hiPass * (filtered + raw - previous);
    previous = raw;
    bassValue += bass * (filtered - bassValue);
    let sample = (filtered + bassValue * bassGain + (filtered - bassValue) * highGain) * midGain;
    if (noise) {
      noiseEnvelope += .005 * (Math.abs(sample) - noiseEnvelope);
      gate += .001 * (Math.min(1, Math.max(.12, (noiseEnvelope / (noise * .015)) ** 2)) - gate);
      sample *= gate;
    }
    const peak = Math.abs(sample);
    envelope += (peak > envelope ? rising : falling) * (peak - envelope);
    if (envelope > ceiling) sample *= (ceiling / envelope) ** (1 - 1 / ratio);
    const slot = index % ring.length;
    const echo = ring[slot], early = ring[(slot + Math.round(rate * .27085)) % ring.length];
    ring[slot] = sample + echo * .28;
    const t = index / rate;
    const beat = t % .48, frequency = [130.81, 164.81, 196, 261.63][Math.floor(t / .48) % 4];
    const accompaniment = index < pcm.length ? .028 * Math.sin(2 * Math.PI * frequency * t) *
      Math.min(1, beat / .02) * Math.exp(-beat * 9) : 0;
    const value = (sample + (echo + early * .5) * reverb) * vocal + accompaniment * backing;
    mixed[index] = Math.max(-limit, Math.min(limit, value));
  }
  return mixed;
}

export function attachPractice(root, engine) {
  const canvas = root.querySelector('#mic-wave');
  const plot = canvas.getContext('2d');
  const status = root.querySelector('#mic-test-status');
  const record = root.querySelector('[data-practice=record]');
  const replay = [...root.querySelectorAll('[data-practice=raw],[data-practice=mix]')];
  let running = false, closed = false, pending = false, animation, timer, playback, recording, rate;
  let samples = [], count = 0, peak = 0;

  function stopPlayback() {
    try { playback?.stop(); } catch {}
    playback = null;
  }
  async function listen(processed) {
    if (!recording || closed || running) return;
    stopPlayback();
    await engine.ctx.resume();
    if (closed) return;
    const parameters = Object.fromEntries([...root.querySelectorAll('[data-practice-unit]')].map(el => [el.name, Number(el.value)]));
    const signal = processed ? mixPractice(recording, rate, parameters) : recording;
    const audio = engine.ctx.createBuffer(1, signal.length, rate);
    audio.copyToChannel(signal, 0);
    const source = engine.ctx.createBufferSource();
    const gain = engine.ctx.createGain();
    gain.gain.value = .8;
    source.buffer = audio;
    source.connect(gain);
    gain.connect(engine.master);
    source.onended = () => gain.disconnect();
    playback = source;
    source.start();
  }

  function draw(analyser) {
    const live = analyser ? new Float32Array(analyser.fftSize) : null;
    const stroke = getComputedStyle(canvas).color;
    const tick = () => {
      if (!running || closed) return;
      if(live)analyser.getFloatTimeDomainData(live);
      const data=live||samples.at(-1)||[0,0];
      plot.clearRect(0, 0, canvas.width, canvas.height);
      plot.strokeStyle = stroke;
      plot.lineWidth = 2;
      plot.beginPath();
      for (let i = 0; i < data.length; i++) {
        const x = i / (data.length - 1) * canvas.width;
        const y = (.5 - data[i] / 2) * canvas.height;
        if (i === 0) plot.moveTo(x, y);
        else plot.lineTo(x, y);
      }
      plot.stroke();
      animation = requestAnimationFrame(tick);
    };
    tick();
  }

  function finish() {
    if (!running || closed) return;
    running = false;
    clearTimeout(timer);
    cancelAnimationFrame(animation);
    engine.onTestFrame = null;
    engine.stopMicTest();
    record.textContent = '重新录制';
    if (count < rate / 4) {
      status.textContent = '录音太短，请再试一次。';
      return;
    }
    recording = new Float32Array(count);
    let position = 0;
    for (const part of samples) {
      recording.set(part, position);
      position += part.length;
    }
    samples = [];
    status.textContent = peak < .009 ? '几乎没收到声音，请检查麦克风或权限。'
      : peak > .97 ? '收到声音，但音量偏大。你可以播放确认。'
      : '已收到声音，正在回放。';
    for (const button of replay) button.disabled = false;
    void listen(false).catch(() => { status.textContent = '已录好，请点击「听原声」。'; });
  }

  async function start() {
    if (pending || closed) return;
    pending = true;
    record.disabled = true;
    stopPlayback();
    try {
      status.textContent = '等待麦克风授权…';
      const analyser = await engine.startMicTest();
      if (closed) {
        engine.stopMicTest();
        return;
      }
      samples = [];
      count = 0;
      peak = 0;
      rate = engine.ctx.sampleRate;
      recording = null;
      for (const button of replay) button.disabled = true;
      running = true;
      engine.onTestFrame = (data, sampleRate) => {
        rate = sampleRate;
        const part = data.subarray(0, Math.max(0, rate * 8 - count));
        if (!part.length) return;
        samples.push(part);
        count += part.length;
        for (const sample of part) peak = Math.max(peak, Math.abs(sample));
        status.textContent = `录制中 · ${(count / rate).toFixed(1)} 秒`;
        if (count >= rate * 8) finish();
      };
      record.textContent = '停止并回放';
      status.textContent = '录制中，可以开始说话或唱歌。';
      draw(analyser);
      timer = setTimeout(finish, 8600);
    } catch (error) {
      status.textContent = error.name === 'NotAllowedError' ? '麦克风权限未开启，请授权后重试。' : error.message;
    } finally {
      pending = false;
      record.disabled = false;
    }
  }

  function updateSlider(input) {
    input.closest('label').querySelector('output').textContent = amount(Number(input.value), input.dataset.practiceUnit);
  }
  root.addEventListener('input', event => {
    if (event.target.dataset.practiceUnit !== undefined) updateSlider(event.target);
  });
  root.addEventListener('click', event => {
    const action = event.target.closest('[data-practice]')?.dataset.practice;
    if (action === 'record') {
      if (running) finish();
      else void start();
    } else if (action === 'raw' || action === 'mix') {
      void listen(action === 'mix').catch(error => { status.textContent = error.message; });
    } else if (presets[action]) {
      for (const [name, value] of Object.entries(presets[action])) {
        const input = root.querySelector(`[name="${name}"]`);
        input.value = value;
        updateSlider(input);
      }
    }
  });
  return () => {
    closed = true;
    clearTimeout(timer);
    cancelAnimationFrame(animation);
    if (running) engine.stopMicTest();
    engine.onTestFrame = null;
    samples = [];
    recording = null;
    stopPlayback();
  };
}
