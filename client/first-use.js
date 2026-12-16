const steps = [
  {title: '房间和在线人数', at: '.topbar', text: '顶部显示聚会名称和在线人数。右上角的下载可以找歌会录音，网页也能下载安装包。'},
  {title: '主持人和舞台', at: '.stage-head', text: '开唱后，歌名和歌手会显示在上方。合唱时，每句歌词左边会标明谁来唱。'},
  {title: '歌词和进度', at: '#lyrics, .stage-tools [data-action=monitor]', text: '演唱时歌词会跟着伴奏走。没有时间标记的歌词可以手动滑动。在「收听」里能调整歌词行数。'},
  {title: '选歌和排麦', at: '.desktop-join button, .stage-actions [data-action=pick-songs], [data-room-queue], .queue-dock', text: '选一首歌，确认升降调。空麦时直接上麦，有人唱时自动排队。点「排麦」看顺序。'},
  {title: '查看房间成员', at: '.online-pill', text: '点顶部在线人数查看成员。主持人能管理排麦，管理员还能任命主持人。'},
  {title: '房间设置', at: '.stage-tools [data-action=menu]', text: '在「设置」里可换头像、保存身份和调整个人收听。管理员也在这里配置歌词识别和结束聚会。'},
  {title: '自己的收听', at: '.stage-tools [data-action=monitor]', text: '点「收听」调整自己的音量、切换麦克风或试麦。这里的设置只对你生效。'},
  {title: '试麦和回放', at: '[data-practice=record]', text: '点击「录一段试麦」，说几秒话或唱一句。停止后会回放，确认收得到声音。', panel: 'mictest'},
  {title: '用自己的声音试调音', at: '.practice-controls', text: '切换预设，或者拖动人声、伴奏、混响和降噪。点「听调音后」对比原声。主持人和管理员可在舞台旁的「调音」里把调整应用到观众听到的声音。', panel: 'mictest'},
  {title: '长按说话', at: '#mic-button', text: '准备和暂停时已静音，按住临时发言，松开就停。开唱后全房可听并自动录音，点话筒即可静音。主持人可在「收听」里主动开麦。'},
  {title: '送礼喝彩', at: '.dock [data-action=gift]', text: '点「送礼喝彩」，给正在唱或已经唱完的朋友送礼。每场有 1000 憨币，礼物会匿名显示。'},
  {title: '发消息和表情包', at: '.inline-chat-form, .dock [data-action=chat]', text: '电脑空闲时可在右侧直接输入。也可以点「聊天」打开输入栏，发送文字或表情包。'},
];

export class FirstUseGuide {
  constructor({openPanel, closePanel, saveResult}) {
    Object.assign(this, {openPanel, closePanel, saveResult});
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
    if (step.panel && !document.querySelector('.mic-practice')) await this.openPanel(step.panel);
    else if (!step.panel) this.closePanel();
    if (!this.card) return;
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
    const practice = document.querySelector('.mic-practice');
    practice?.closest('.layer')?.classList.add('guide-showing');
    const target = this.highlight;
    target?.scrollIntoView({block:'nearest'});
    const rect = target?.getBoundingClientRect();
    if (practice && rect && rect.bottom > this.card.getBoundingClientRect().top - 14) {
      const body = practice.closest('.layer-body');
      body.scrollTop += Math.min(rect.top - body.getBoundingClientRect().top - 10, rect.bottom - this.card.getBoundingClientRect().top + 14);
    }
    this.card.classList.toggle('guide-near-top', !practice && !!rect && rect.bottom > window.innerHeight * .63);
  }

  async finish(result) {
    this.dismiss();
    this.closePanel();
    await this.saveResult(result);
  }

  dismiss() {
    this.highlight?.classList.remove('guide-highlight');
    document.querySelector('.layer.guide-showing')?.classList.remove('guide-showing');
    this.card?.remove();
    this.card = null;
    this.index = -1;
  }
}
