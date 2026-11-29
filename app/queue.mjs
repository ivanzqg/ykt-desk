import { SPEEDS, VIDEO_TYPE, ARTICLE_TYPE, isQueueableTaskType } from './browser-core.mjs';

const wait = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true });
});
export function isServerCompleted(progress) { return progress?.completed === true || Number(progress?.completed) === 1; }
export function needsForeground(video) { return video?.requiresForeground === true && (video.visibilityState !== 'visible' || video.focused !== true); }
export function isAuthFailure(message) { return /登录|HTTP 401|HTTP 403|访问权限/.test(String(message || '')); }

export class PlaybackQueue {
  constructor(bridge, findTask, update, refresh, timing = {}) {
    this.bridge = bridge; this.findTask = findTask; this.update = update; this.refresh = refresh;
    this.pollMs = timing.pollMs || 2000; this.verifyMs = timing.verifyMs || 5000; this.verifyAttempts = timing.verifyAttempts || 6; this.loadAttempts = timing.loadAttempts || 30;
    this.articleSettleMs = timing.articleSettleMs ?? 1000;
    this.autoRecover = timing.autoRecover ?? false;
    this.focusRecoverAttempts = timing.focusRecoverAttempts ?? 3;
    this.autoRetryLimit = timing.autoRetryLimit ?? 2;
    this.retryDelayMs = timing.retryDelayMs ?? this.pollMs;
    this.state = { status:'idle', items:[], activeId:null, speed:1.5, muted:false, requiresForeground:null, message:'选择视频或图文，开始学习', updatedAt:null };
    this.runner = null; this.controller = null; this.resumePending = false;
  }
  emit() { this.state.updatedAt = new Date().toISOString(); this.update(); }
  async start(ids, speed, {muted=false} = {}) {
    if (this.runner || ['running','paused','needs_attention'].includes(this.state.status)) throw new Error('请先停止当前队列');
    if (!SPEEDS.includes(speed)) throw new Error('无效倍速');
    if (typeof muted !== 'boolean') throw new Error('无效的静音选项');
    const unique = [...new Set(ids)];
    if (!unique.length || unique.length > 200) throw new Error('请选择 1–200 个视频或图文任务');
    const items = unique.map(id => {
      const found = this.findTask(id);
      if (!found || !isQueueableTaskType(found.task.type)) throw new Error('队列只能包含当前课程列表中的视频或图文');
      if (found.task.expired || found.task.status === 'completed') throw new Error('请选择未完成且未超时的视频或图文');
      return { id, courseId:found.course.id, type:found.task.type, name:found.task.name, courseName:found.course.name, status:'queued', position:0, duration:0, coverage:null, speed, muted, message:'' };
    });
    this.state = { status:'running', items, activeId:null, speed, muted, requiresForeground:null, message:items[0]?.type === ARTICLE_TYPE ? '正在打开图文' : '正在打开视频', updatedAt:null };
    this.bridge.muted = muted;
    this.resumePending = false;
    this.controller = new AbortController();
    this.emit();
    this.runner = this.run(this.controller.signal).finally(() => { this.runner = null; });
  }
  async pause() {
    if (!['running','waiting_focus'].includes(this.state.status)) return;
    this.state.status = 'paused'; this.state.message = '已暂停'; this.emit();
    this.resumePending = true;
    await this.bridge.pause();
  }
  resume() {
    if (!['paused','needs_attention'].includes(this.state.status)) return;
    this.state.status = 'running'; this.state.message = '继续学习'; this.emit();
  }
  async stop() {
    if (!this.runner) { this.state.status = 'stopped'; this.state.message = '已停止'; this.emit(); return; }
    this.state.status = 'stopping'; this.controller.abort(); this.emit();
    await this.bridge.pause().catch(() => {});
    await this.runner;
  }
  async skip() {
    const item = this.state.items.find(i => i.id === this.state.activeId);
    if (!item) return;
    item.skipRequested = true; item.status = 'skipped'; item.message = '已跳过';
    this.state.status = 'running'; await this.bridge.pause().catch(() => {}); this.emit();
  }
  async setSpeed(speed) {
    if (!SPEEDS.includes(speed)) throw new Error('无效倍速');
    const active = this.state.items.find(i => i.id === this.state.activeId);
    if (active && active.type === VIDEO_TYPE && ['running','paused'].includes(this.state.status)) await this.bridge.setSpeed(speed);
    this.state.speed = speed; this.emit();
  }
  async setMuted(muted) {
    if(typeof muted!=='boolean')throw new Error('无效的静音选项');
    this.state.muted=muted;
    const active = this.state.items.find(i => i.id === this.state.activeId);
    if (!active || active.type === VIDEO_TYPE) await this.bridge.setMuted(muted);
    else this.bridge.muted = muted;
    for(const item of this.state.items)item.muted=muted;
    this.emit();
  }
  async gate(signal, item) {
    while (!signal.aborted && !item.skipRequested && ['paused','needs_attention'].includes(this.state.status)) {
      await this.bridge.pause().catch(() => {}); await wait(this.pollMs,signal);
    }
    return !signal.aborted && !item.skipRequested;
  }
  async waitForForeground(signal,item) {
    let focusRetries = 0;
    while (!signal.aborted && !item.skipRequested) {
      if (!await this.gate(signal,item)) return false;
      const video = await this.bridge.playerState();
      if (signal.aborted || item.skipRequested) return false;
      if (video.attention) {
        const error = new Error(video.attention);
        error.recoverable = false;
        error.modalAttention = true;
        throw error;
      }
      if (video.error) throw new Error(video.error);
      this.state.requiresForeground = video.requiresForeground ?? null;
      if (!needsForeground(video)) {
        if (this.state.status === 'waiting_focus') {
          this.state.status = 'running'; item.status = 'playing';
          item.message = '播放页已回到前台，从原位置继续'; this.state.message = item.message; this.emit();
        }
        return true;
      }
      if (this.autoRecover) {
        if (focusRetries < this.focusRecoverAttempts) {
          focusRetries++;
          await (this.bridge.ensureFocus ? this.bridge.ensureFocus() : this.bridge.focusPlayer?.())?.catch(() => {});
          if (signal.aborted || item.skipRequested) return false;
          await wait(Math.min(this.pollMs, 500), signal);
          continue;
        }
        const error = new Error('自动恢复播放页焦点未成功');
        error.recoverable = false;
        error.deferReason = 'focus';
        throw error;
      }
      if (this.state.status !== 'waiting_focus') {
        await this.bridge.pause();
        if (signal.aborted || item.skipRequested) return false;
        if (this.state.status === 'paused') continue;
        this.state.status = 'waiting_focus'; item.status = 'waiting_focus';
        item.message = '此课程要求播放窗口保持焦点。切换标签或窗口会暂停，请点击“返回播放页”后继续观看。';
        this.state.message = item.message; this.emit();
      }
      await wait(this.pollMs,signal);
    }
    return false;
  }
  attention(item, message) {
    item.status = 'needs_attention'; item.message = message;
    this.state.status = 'needs_attention'; this.state.message = message; this.emit();
  }
  async runArticle(signal, item, course, task) {
    item.status = 'loading'; item.message = '正在打开图文页面'; this.state.message = item.message; this.emit();
    await this.bridge.navigateArticle(course, task);
    if (!await this.gate(signal, item)) return false;
    let state = null;
    if (typeof this.bridge.articleState === 'function') {
      for (let n = 0; n < this.loadAttempts && !signal.aborted && !item.skipRequested; n++) {
        if (!await this.gate(signal, item)) return false;
        state = await this.bridge.articleState();
        if (state?.attention) {
          const error = new Error(state.attention);
          error.recoverable = false;
          error.modalAttention = true;
          throw error;
        }
        if (state?.loaded) break;
        await wait(this.pollMs, signal);
      }
      if (signal.aborted || item.skipRequested) return false;
      if (!state?.loaded) {
        const error = new Error('图文页面加载超时，请在雨课堂页检查登录或网络');
        error.authFailure = false;
        throw error;
      }
    }
    if (this.articleSettleMs > 0) await wait(this.articleSettleMs, signal);
    if (signal.aborted || item.skipRequested) return false;
    if (!await this.gate(signal, item)) return false;
    await this.bridge.closePlayer?.().catch(() => {});
    item.status = 'completed';
    item.coverage = 1;
    item.message = '图文页面已加载完成';
    this.state.message = item.message;
    this.emit();
    return true;
  }
  async run(signal) {
    try {
      for (const item of this.state.items) {
        if (signal.aborted) break;
        this.state.activeId = item.id;
        let finished = false, reusePlayer = false, autoRetries = 0;
        while (!finished && !signal.aborted && !item.skipRequested) {
          if (!await this.gate(signal,item)) break;
          try {
            const { course, task } = this.findTask(item.id);
            if (task.type === ARTICLE_TYPE) {
              if (await this.runArticle(signal, item, course, task)) finished = true;
              continue;
            }
            item.status = 'loading'; item.message = '正在加载播放器'; this.emit();
            const before = await this.bridge.progress(course,task);
            if (signal.aborted || item.skipRequested) break;
            if (isServerCompleted(before)) { this.complete(item,before); finished = true; continue; }
            if (!reusePlayer) await this.bridge.navigateVideo(course,task);
            reusePlayer = false;
            if (!await this.gate(signal,item)) break;
            let ready;
            for (let n = 0; n < this.loadAttempts && !signal.aborted; n++) {
              if (!await this.gate(signal,item)) break;
              ready = await this.bridge.playerState();
              if (ready.attention) {
                const error = new Error(ready.attention);
                error.recoverable = false;
                error.modalAttention = true;
                throw error;
              }
              if (ready.error) throw new Error(ready.error);
              if (ready.exists && ready.duration > 0) break;
              await wait(this.pollMs,signal);
            }
            if (signal.aborted || item.skipRequested) break;
            if (!ready?.duration) {
              const error = new Error('播放器未就绪，请在雨课堂页检查登录或网络');
              error.authFailure = false;
              throw error;
            }
            this.state.requiresForeground = ready.requiresForeground ?? null; this.emit();
            if (!await this.waitForForeground(signal,item)) break;
            const appliedSpeed = await this.bridge.setSpeed(this.state.speed);
            if (Number.isFinite(appliedSpeed)) item.speed = appliedSpeed;
            if (!await this.gate(signal,item)) break;
            await this.bridge.play();
            let lastPosition = -1, stalled = 0, checks = 0, failures = 0, advanced = false;
            while (!signal.aborted && !item.skipRequested) {
              const wasPaused = this.state.status === 'paused';
              if (!await this.gate(signal,item)) break;
              if (wasPaused || this.resumePending) {
                this.resumePending = false;
                if (!await this.waitForForeground(signal,item)) break;
                const applied = await this.bridge.setSpeed(this.state.speed);
                if (Number.isFinite(applied)) item.speed = applied;
                await this.bridge.play(); stalled = 0;
              }
              const video = await this.bridge.playerState();
              if (signal.aborted || item.skipRequested) break;
              if (video.attention) {
                const error = new Error(video.attention);
                error.recoverable = false;
                error.modalAttention = true;
                throw error;
              }
              if (video.error) throw new Error(video.error);
              if (!video.exists) throw new Error('播放器已关闭或离开视频页');
              if (!video.ended && needsForeground(video)) {
                if (!await this.waitForForeground(signal,item)) break;
                const applied = await this.bridge.setSpeed(this.state.speed);
                if (Number.isFinite(applied)) item.speed = applied;
                await this.bridge.play(); stalled = 0;
                continue;
              }
              item.position = video.currentTime; item.duration = video.duration; item.speed = video.rate;
              item.muted = video.muted ?? this.state.muted;
              item.status = video.ended ? 'verifying' : 'playing';
              item.message = video.ended ? '正在核对服务器完成状态' : '正在正常播放';
              this.state.message = item.message; this.emit();
              if (checks++ % 5 === 0 || video.ended) {
                try {
                  const progress = await this.bridge.progress(course,task); failures = 0;
                  item.coverage = Number(progress.rate || 0);
                  if (isServerCompleted(progress)) { this.complete(item,progress); finished = true; await this.bridge.pause(); break; }
                } catch (error) { if (++failures >= 3) throw error; }
              }
              if (video.ended) {
                await this.bridge.pause().catch(() => {});
                let verified = false;
                for (let n = 0; n < this.verifyAttempts && !signal.aborted && !item.skipRequested; n++) {
                  if (!await this.gate(signal,item)) break;
                  await wait(this.verifyMs,signal);
                  if (signal.aborted || item.skipRequested) break;
                  const progress = await this.bridge.progress(course,task);
                  item.coverage = Number(progress.rate || 0); this.emit();
                  if (isServerCompleted(progress)) { this.complete(item,progress); verified = true; finished = true; break; }
                }
                if (!verified && !signal.aborted && !item.skipRequested) throw new Error('视频已播放结束，服务器仍未确认完成。请检查观看日志；继续将从服务器记录的位置重播。');
                break;
              }
              if (video.paused && this.state.status !== 'paused') {
                const error = new Error(video.requiresForeground
                  ? '播放器已暂停。此课程要求播放窗口保持焦点，请返回播放页；点击继续将保留当前播放位置。'
                  : '雨课堂播放器已暂停，请检查是否有提示，再点击继续');
                error.resumeInPlace = true;
                throw error;
              }
              if (lastPosition >= 0 && video.currentTime > lastPosition + 0.05) {
                if (!advanced) { advanced = true; autoRetries = 0; }
              }
              stalled = video.currentTime <= lastPosition + 0.05 ? stalled + 1 : 0;
              lastPosition = video.currentTime;
              if (stalled * this.pollMs >= 60000) throw new Error('视频一分钟没有推进，请检查网络或页面提示');
              await wait(this.pollMs,signal);
            }
          } catch (error) {
            if (signal.aborted || item.skipRequested) break;
            reusePlayer = error.resumeInPlace === true;
            if (item.type === VIDEO_TYPE) await this.bridge.pause().catch(() => {});
            const authFailure = error.authFailure !== false && isAuthFailure(error.message);
            if (this.autoRecover && !authFailure) {
              if (error.recoverable !== false && autoRetries < this.autoRetryLimit) {
                autoRetries++;
                item.status = 'loading';
                item.message = `${item.type === ARTICLE_TYPE ? '加载异常' : '播放异常'}，自动重试（${autoRetries}/${this.autoRetryLimit}）：${error.message}`;
                this.state.status = 'running';
                this.state.message = item.message;
                this.emit();
                await wait(this.retryDelayMs, signal);
                continue;
              }
              item.status = 'deferred';
              item.message = error.message;
              this.state.status = 'running';
              this.state.message = error.message;
              this.emit();
              break;
            }
            if (authFailure) item.authFailure = true;
            this.attention(item,error.message);
            if (!await this.gate(signal,item)) break;
          }
        }
        if (item.type === VIDEO_TYPE) await this.bridge.pause().catch(() => {});
        if (item.skipRequested) {
          if (item.type === ARTICLE_TYPE) await this.bridge.closePlayer?.().catch(() => {});
          item.status = 'skipped'; item.message = '已跳过'; this.emit();
        }
        if (finished) await this.refresh(item.courseId).catch(() => {});
      }
    } finally {
      await this.bridge.pause().catch(() => {});
      if (this.state.items.some(item => item.type === ARTICLE_TYPE && ['loading','needs_attention'].includes(item.status))) {
        await this.bridge.closePlayer?.().catch(() => {});
      }
      for (const item of this.state.items) if (['loading','playing','verifying','needs_attention','waiting_focus'].includes(item.status)) { item.status = 'stopped'; item.message = '已停止'; }
      this.state.activeId = null;
      this.state.status = signal.aborted ? 'stopped' : 'finished';
      this.state.message = signal.aborted ? '已停止，任务已暂停' : '队列已结束'; this.emit();
    }
  }
  complete(item, progress) { item.status = 'completed'; item.coverage = Number(progress.rate || 0); item.message = '服务器已确认完成'; this.emit(); }
}
