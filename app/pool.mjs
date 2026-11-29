import { PlaybackQueue } from './queue.mjs';
import { SPEEDS, VIDEO_TYPE, isQueueableTaskType } from './browser-core.mjs';

export const PLAYBACK_MODES = ['background','foreground'];
export const MAX_CONCURRENCY = 16;
export function validatePlaybackOptions(mode,concurrency) {
  if (!PLAYBACK_MODES.includes(mode)) throw new Error('无效的播放方式');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) throw new Error(`并发数请选择 1–${MAX_CONCURRENCY}`);
  if (mode === 'foreground' && concurrency !== 1) throw new Error('前台模式仅支持同时播放一个视频');
}
const sleep = (ms,signal) => new Promise(resolve=>{
  if(signal.aborted)return resolve();
  const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
  const timer=setTimeout(finish,ms);signal.addEventListener('abort',finish,{once:true});
});

export class PlaybackPool {
  constructor(bridge,findTask,update,refresh,{timing = {}, planChanged = ()=>{}} = {}) {
    this.bridge=bridge;this.findTask=findTask;this.update=update;this.refresh=refresh;
    this.timing=timing;this.planChanged=planChanged;
    this.requeueLimit=timing.requeueLimit ?? 1;
    this.cooldownUntil=new Map();
    this.active=new Map();this.controller=null;this.runner=null;this.starting=false;this.adding=false;
    this.state={status:'idle',items:[],activeId:null,activeIds:[],mode:'background',concurrency:2,speed:1.5,muted:false,requiresForeground:null,message:'选择视频或图文，开始学习',updatedAt:null};
  }
  emit() {
    const live=[...this.active.values()];
    this.state.activeIds=live.filter(x=>!['completed','skipped','stopped','deferred','failed'].includes(x.item.status)).map(x=>x.item.id);
    this.state.activeId=this.state.activeIds[0] || null;
    this.state.requiresForeground=live.some(x=>x.queue.state.requiresForeground===true);
    if(!['paused','stopping','stopped','finished'].includes(this.state.status) && live.length){
      const playing=live.filter(x=>['running'].includes(x.queue.state.status));
      const attentionItem=live.find(x=>x.queue.state.status==='needs_attention')?.item;
      const authAttention=live.find(x=>x.queue.state.status==='needs_attention' && x.item.authFailure)?.item;
      this.state.status=authAttention?'needs_attention':playing.length?'running':attentionItem?'needs_attention':live.some(x=>x.queue.state.status==='waiting_focus')?'waiting_focus':'running';
      this.state.message=this.state.status==='needs_attention'?(authAttention?`登录或权限失效，请重新登录后点击继续：${authAttention.message}`:'部分任务需要处理，请查看各任务状态'):this.state.status==='waiting_focus'?'请返回前台播放页':`同时进行 ${playing.length} / ${this.state.concurrency} 个任务`;
    }
    this.state.updatedAt=new Date().toISOString();this.update();
  }
  hasAuthAttention() {
    return [...this.active.values()].some(x=>x.queue.state.status==='needs_attention' && x.item.authFailure);
  }
  async start(ids,speed,{mode='background',concurrency=2,muted=false}={}) {
    if(this.runner || this.starting || this.adding)throw new Error('请先停止当前队列并等待添加完成');
    validatePlaybackOptions(mode,concurrency);
    if(typeof muted!=='boolean')throw new Error('无效的静音选项');
    if(!SPEEDS.includes(speed))throw new Error('无效倍速');
    const items=this.makeItems(this.uniqueIds(ids),speed,muted);
    this.starting=true;
    this.controller=new AbortController();
    this.cooldownUntil.clear();
    try {
      await this.checkPolicies(items,concurrency);
      if(this.controller.signal.aborted)throw new Error('队列启动已取消');
      this.state={status:'running',items,activeId:null,activeIds:[],mode,concurrency,speed,muted,requiresForeground:null,message:'正在启动播放会话',updatedAt:null};
      this.emit();this.planChanged(this.plan());
      this.runner=this.run(this.controller.signal).finally(()=>{this.runner=null;});
    } finally {this.starting=false;}
  }
  uniqueIds(ids) {
    if(!Array.isArray(ids) || !ids.every(id=>typeof id==='string'))throw new Error('无效的任务列表');
    const unique=[...new Set(ids)];
    if(!unique.length || unique.length>200)throw new Error('请选择 1–200 个视频或图文任务');
    return unique;
  }
  makeItems(ids,speed,muted) {
    return ids.map(id=>{
      const found=this.findTask(id);
      if(!found || found.course.error || !isQueueableTaskType(found.task.type) || found.task.expired || ['completed','unknown'].includes(found.task.status))throw new Error('请选择已同步成功课程中未完成且未超时的视频或图文');
      return {id,courseId:found.course.id,type:found.task.type,name:found.task.name,courseName:found.course.name,status:'queued',position:0,duration:0,coverage:null,speed,muted,message:'',requeued:0};
    });
  }
  async checkPolicies(items,concurrency) {
    if(concurrency<=1)return;
    const courseCounts=new Map();
    for(const item of items)if(item.type===VIDEO_TYPE)courseCounts.set(item.courseId,(courseCounts.get(item.courseId)||0)+1);
    for(const [courseId,count]of courseCounts){
      if(count>1 && !(await this.bridge.playbackPolicy(courseId)).multiplePlayAllowed)throw new Error('课程设置不允许同时播放多视频，请将并发数设为 1');
    }
  }
  async enqueue(ids,speed,options={}) {
    if(this.runner && ['finished','stopped'].includes(this.state.status))await this.runner;
    if(!this.runner){await this.start(ids,speed,options);return this.state.items.length;}
    if(this.starting || this.adding || this.controller.signal.aborted)throw new Error('队列正在启动、停止或添加，请稍候');
    const controller=this.controller;
    const known=new Set(this.state.items.map(i=>i.id));
    const newIds=this.uniqueIds(ids).filter(id=>!known.has(id));
    if(!newIds.length)return 0;
    if(this.state.items.length+newIds.length>200)throw new Error('一个队列最多容纳 200 个任务');
    this.adding=true;
    try {
      const items=this.makeItems(newIds,this.state.speed,this.state.muted);
      await this.checkPolicies([...this.state.items.filter(i=>!['completed','skipped','stopped','failed'].includes(i.status)),...items],this.state.concurrency);
      if(controller.signal.aborted || this.controller!==controller)throw new Error('队列已停止，未添加新任务');
      // Speed/mute may change while the read-only policy request is pending.
      for(const item of items){item.speed=this.state.speed;item.muted=this.state.muted;}
      this.state.items.push(...items);this.planChanged(this.plan());this.emit();
      return items.length;
    } finally {this.adding=false;}
  }
  plan() { return {ids:this.state.items.filter(i=>!['completed','skipped'].includes(i.status)).map(i=>i.id),mode:this.state.mode,concurrency:this.state.concurrency,speed:this.state.speed,muted:this.state.muted}; }
  async runItem(item,signal) {
    let queue,lane;
    try {lane=this.bridge.createPlaybackLane(this.state.mode);}
    catch(error){item.status='failed';item.message=error.message;this.emit();return;}
    const innerTiming={...this.timing,autoRecover:this.timing.autoRecover ?? true};
    queue=new PlaybackQueue(lane,this.findTask,()=>{
      const inner=queue.state.items[0];
      if(inner){
        const requeued=item.requeued || 0;
        Object.assign(item,inner,{requeued});
      }
      if(item.authFailure && queue.state.status==='needs_attention'){
        for(const [otherId,other] of this.active)if(otherId!==item.id)other.queue.pause().catch(()=>{});
      }
      this.emit();
    },async()=>{},innerTiming);
    this.active.set(item.id,{item,queue,lane});
    try {
      await queue.start([item.id],this.state.speed,{muted:this.state.muted});
      if(this.state.status==='paused')await queue.pause();
      if(signal.aborted)await queue.stop();
      await queue.runner;
      if(item.status==='completed')await this.refresh(item.courseId).catch(()=>{});
      else if(item.status==='deferred' && !signal.aborted && !item.skipRequested){
        if((item.requeued || 0) < this.requeueLimit){
          item.requeued=(item.requeued || 0)+1;
          item.status='queued';
          item.position=0;
          item.message=`自动重试未恢复，已移到队尾再试（第 ${item.requeued}/${this.requeueLimit} 轮）：${item.message}`;
          this.cooldownUntil.set(item.id, Date.now() + (this.timing.requeueDelayMs ?? this.timing.pollMs ?? 200));
          const idx=this.state.items.indexOf(item);
          if(idx>=0){this.state.items.splice(idx,1);this.state.items.push(item);}
        }else{
          item.status='failed';
          item.message=`自动重播一轮仍未恢复：${item.message}`;
        }
      }
    } catch(error) {item.status='failed';item.message=error.message;}
    finally {
      await lane.close().catch(()=>{});this.bridge.lanes?.delete(lane);
      this.active.delete(item.id);this.planChanged(this.plan());this.emit();
    }
  }
  async run(signal) {
    const jobs=new Set();
    try {
      while(!signal.aborted){
        while(this.state.status!=='paused' && !this.hasAuthAttention() && !signal.aborted && jobs.size<this.state.concurrency){
          const now=Date.now();
          const item=this.state.items.find(i=>i.status==='queued' && !this.active.has(i.id) && (this.cooldownUntil.get(i.id) || 0) <= now);
          if(!item)break;
          this.cooldownUntil.delete(item.id);
          item.status='loading';
          const job=this.runItem(item,signal);
          jobs.add(job);job.then(()=>jobs.delete(job),()=>jobs.delete(job));
        }
        const hasQueued=this.state.items.some(i=>i.status==='queued');
        if(!jobs.size && !hasQueued && !this.adding)break;
        await sleep(this.timing.pollMs || 200,signal);
      }
    }
    finally {
      await Promise.allSettled(jobs);
      for(const item of this.state.items)if(['queued','loading','playing','verifying','needs_attention','waiting_focus','deferred'].includes(item.status)){item.status='stopped';item.message='已停止';}
      this.state.activeIds=[];this.state.activeId=null;this.state.status=signal.aborted?'stopped':'finished';
      this.state.message=signal.aborted?'已停止，所有播放会话已暂停':'队列已结束';this.planChanged(this.plan());this.emit();
    }
  }
  async pause() {
    if(!this.runner)return;
    this.state.status='paused';this.state.message='所有视频已暂停';this.emit();
    await Promise.all([...this.active.values()].map(x=>x.queue.pause()));
  }
  resume(id) {
    if(!this.runner)return;
    this.state.status='running';
    for(const [taskId,x]of this.active)if(!id||id===taskId){x.item.authFailure=false;x.queue.resume();}
    this.emit();
  }
  async stop() {
    if(this.starting)this.controller?.abort();
    if(this.runner){
      this.state.status='stopping';this.controller.abort();this.emit();
      await Promise.all([...this.active.values()].map(x=>x.queue.stop()));
      await this.runner;
    }else{this.state.status='stopped';this.state.message='已停止';this.emit();}
  }
  async skip(id=this.state.activeId) {
    const entry=this.active.get(id);
    if(entry)await entry.queue.skip();
    else{const item=this.state.items.find(x=>x.id===id);if(item?.status==='queued')item.status='skipped';}
    this.emit();
  }
  async setSpeed(speed) {
    if(!SPEEDS.includes(speed))throw new Error('无效倍速');
    const outcomes=await Promise.allSettled([...this.active.values()].map(x=>x.queue.setSpeed(speed)));
    this.state.speed=speed;this.emit();
    const error=outcomes.find(x=>x.status==='rejected');if(error)throw error.reason;
  }
  async setMuted(muted) {
    if(typeof muted!=='boolean')throw new Error('无效的静音选项');
    this.state.muted=muted;
    for(const item of this.state.items)if(item.status==='queued')item.muted=muted;
    const outcomes=await Promise.allSettled([...this.active.values()].map(x=>x.queue.setMuted(muted)));
    this.planChanged(this.plan());this.emit();
    const error=outcomes.find(x=>x.status==='rejected');if(error)throw error.reason;
  }
  async focusPlayer(id=this.state.activeId) {const entry=this.active.get(id);if(entry)await entry.lane.focusPlayer();}
}
