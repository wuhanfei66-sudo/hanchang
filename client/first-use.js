const steps = [
  {title: '点歌', at: '.stage [data-action=pick-songs], [data-room-queue], .queue-dock', text: '选一首歌就能上麦，有人在唱时自动排队。'},
  {title: '话筒', at: '#mic-button', text: '临时发言可按住说话。点「打开麦克风」能持续聊天，聊完点「关闭麦克风」，点「录音」能播放文件。开唱后自动开麦并录音，点话筒可静音。'},
  {title: '声音', at: '.topbar [data-action=monitor]', text: '在这里试麦、调音量。'},
];

export class FirstUseGuide {
  constructor({closePanel, saveResult}) {
    Object.assign(this, {closePanel, saveResult});
    this.index = -1;
  }

  async start() {
    if (this.index >= 0) return;
    this.closePanel();
    this.card = document.createElement('aside');
    this.card.className = 'first-use-guide';
    this.card.setAttribute('aria-label', '新手引导');
    this.card.addEventListener('click', event => {
      const button = event.target.closest('[data-tour]');
      if (!button) return;
      if (button.dataset.tour === 'skip') void this.finish('skipped');
      if (button.dataset.tour === 'previous') void this.go(this.index - 1);
      if (button.dataset.tour === 'next') {
        if (this.index === steps.length - 1) void this.finish('completed');
        else void this.go(this.index + 1);
      }
    });
    document.body.append(this.card);
    await this.go(0);
  }

  async go(index) {
    const step = steps[index];
    if (!step || !this.card) return;
    this.index = index;
    this.closePanel();
    this.card.innerHTML = `<div class="guide-heading"><strong>${step.title}</strong><small>${index + 1} / ${steps.length}</small></div>
      <p>${step.text}</p>
      <div class="guide-actions">
        <button class="quiet" data-tour="skip">退出引导</button>
        <button class="secondary" data-tour="previous" ${index === 0 ? 'disabled' : ''}>上一步</button>
        <button class="primary" data-tour="next">${index === steps.length - 1 ? '完成' : '下一步'}</button>
      </div>`;
    this.locate();
    this.card.querySelector('[data-tour=next]').focus({preventScroll:true});
  }

  locate() {
    if (this.index < 0 || !this.card) return;
    this.highlight?.classList.remove('guide-highlight');
    this.highlight = steps[this.index].at.split(',').map(selector => document.querySelector(selector))
      .find(el => el?.getClientRects().length) || null;
    this.highlight?.classList.add('guide-highlight');
    const target = this.highlight;
    target?.scrollIntoView({block:'nearest'});
    const rect = target?.getBoundingClientRect();
    this.card.classList.toggle('guide-near-top', !!rect && rect.bottom > window.innerHeight * .63);
  }

  async finish(result) {
    this.dismiss();
    this.closePanel();
    await this.saveResult(result);
  }

  dismiss() {
    this.highlight?.classList.remove('guide-highlight');
    this.card?.remove();
    this.card = null;
    this.index = -1;
  }
}
